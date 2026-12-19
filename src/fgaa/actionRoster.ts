import type { Formation } from './formation';
import type { MemberType, PartySlotMeta } from './partyEditorConfig';
import type { Action, SkillPlan } from './skillPlan';

function fallbackSlotMeta(supportSlot = 2): PartySlotMeta[] {
  return Array.from({ length: 6 }, (_, index) => ({
    instanceId: `slot-${index + 1}`,
    memberType: index === supportSlot ? 'player_support' : 'own',
  }));
}

export type ActionBindingMode = 'follow_position' | 'follow_member';

export interface MemberInstance {
  instanceId: string;
  initialSlot: number;
  svtId: number | null;
  memberType: MemberType;
  isSupport: boolean;
  identityKnown: boolean;
  /** True for any configured servant OR the support slot (even if support servant identity is unspecified). */
  isOccupied: boolean;
}

export interface RosterSnapshot {
  frontline: (MemberInstance | null)[];
  backline: (MemberInstance | null)[];
  retreated: MemberInstance[];
}

export interface ExplicitCardRef {
  frontSlot?: number;
  actorInstanceId?: string;
  kind: 'np' | 'buster' | 'arts' | 'quick' | 'auto';
}

export interface StepActionBinding {
  bindingMode: ActionBindingMode;
  expectedActorInstanceId?: string | null;
  expectedTargetInstanceId?: string | null;
  /** Per-NP expected member instances for single- or multi-NP attack steps. */
  expectedNpInstanceIds?: (string | null)[];
  explicitCards?: ExplicitCardRef[];
  /** Optional natural retreat event immediately after this action (frontline index 0..2). */
  retreatFrontSlot?: number | null;
}

export interface StepAddress {
  wave: number;
  turn: number;
  actionIndex: number;
  flatIndex: number;
}

export type RosterConflictCode =
  | 'actor_mismatch_after_swap_change'
  | 'target_mismatch_after_swap_change'
  | 'empty_actor_slot'
  | 'empty_target_slot'
  | 'unspecified_support_action'
  | 'swap_starting_empty'
  | 'swap_target_empty'
  | 'swap_member_retreated'
  | 'duplicate_np_same_member'
  | 'retreat_no_backup'
  | 'retreat_unknown_backup'
  | 'member_retreated';

export interface RosterConflict {
  address: StepAddress;
  code: RosterConflictCode;
  bindingMode: ActionBindingMode;
  frontSlot?: number;
  backSlot?: number;
  expectedInstanceId?: string | null;
  actualInstanceId?: string | null;
}

export interface TimelineStepResolution {
  address: StepAddress;
  key: string;
  action: Action;
  bindingMode: ActionBindingMode;
  rosterBefore: RosterSnapshot;
  rosterAfter: RosterSnapshot;
  actor: MemberInstance | null;
  allyTargets: (MemberInstance | null)[];
  npActors: (MemberInstance | null)[];
  swappedFront?: MemberInstance | null;
  swappedBack?: MemberInstance | null;
  conflicts: RosterConflict[];
}

export interface SkillPlanTimeline {
  initialRoster: RosterSnapshot;
  steps: TimelineStepResolution[];
  finalRoster: RosterSnapshot;
  conflicts: RosterConflict[];
}

export interface TimelineResolveOptions {
  slotMeta?: PartySlotMeta[] | null;
  bindings?: Record<string, StepActionBinding>;
  defaultBindingMode?: ActionBindingMode;
}

export function stepKey(wave: number, turn: number, actionIndex: number): string {
  return `${wave}:${turn}:${actionIndex}`;
}

export function swapSlotMeta(slots: PartySlotMeta[], from: number, to: number): PartySlotMeta[] {
  if (slots.length !== 6 || from < 0 || from > 5 || to < 0 || to > 5) {
    throw new Error('invalid_slot_meta_swap');
  }
  const next = structuredClone(slots);
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

/** Assigns stable per-slot member instances (preserving own vs support identity even for same svtId). */
export function buildFormationRoster(
  formation: Formation,
  slotMeta?: PartySlotMeta[] | null,
): RosterSnapshot {
  const meta = slotMeta && slotMeta.length === 6 ? slotMeta : fallbackSlotMeta(formation.supportSlot);
  const instances: MemberInstance[] = formation.slots.map((slot, index) => {
    const entry = meta[index];
    const memberType: MemberType =
      entry?.memberType ?? (index === formation.supportSlot ? 'player_support' : 'own');
    const isSupport = index === formation.supportSlot || memberType !== 'own';
    const identityKnown = slot.svtId !== null;
    const isOccupied = identityKnown || isSupport;
    return {
      instanceId: entry?.instanceId || `slot-${index + 1}`,
      initialSlot: index,
      svtId: slot.svtId,
      memberType,
      isSupport,
      identityKnown,
      isOccupied,
    };
  });
  return {
    frontline: [instances[0], instances[1], instances[2]],
    backline: [instances[3], instances[4], instances[5]],
    retreated: [],
  };
}

function cloneRoster(roster: RosterSnapshot): RosterSnapshot {
  return {
    frontline: roster.frontline.map((m) => (m ? { ...m } : null)),
    backline: roster.backline.map((m) => (m ? { ...m } : null)),
    retreated: roster.retreated.map((m) => ({ ...m })),
  };
}

function isRetreated(roster: RosterSnapshot, instanceId: string): boolean {
  return roster.retreated.some((m) => m.instanceId === instanceId);
}

function findFrontlineIndex(roster: RosterSnapshot, instanceId: string): number {
  return roster.frontline.findIndex((m) => m?.instanceId === instanceId);
}

function skillActorFrontSlot(skill: string): number {
  const index = 'abcdefghi'.indexOf(skill);
  return index >= 0 ? Math.floor(index / 3) : -1;
}

function npActorFrontSlot(npToken: string): number {
  const index = '456'.indexOf(npToken);
  return index;
}

function applyNaturalRetreat(
  roster: RosterSnapshot,
  frontSlot: number,
  address: StepAddress,
  bindingMode: ActionBindingMode,
  conflicts: RosterConflict[],
): void {
  if (frontSlot < 0 || frontSlot > 2) return;
  const leaving = roster.frontline[frontSlot];
  if (!leaving || !leaving.isOccupied) return;
  roster.retreated.push(leaving);

  const backupIndex = roster.backline.findIndex((member) => member !== null && member.isOccupied);
  if (backupIndex < 0) {
    roster.frontline[frontSlot] = null;
    conflicts.push({
      address,
      code: 'retreat_no_backup',
      bindingMode,
      frontSlot,
      actualInstanceId: leaving.instanceId,
    });
    return;
  }

  const incoming = roster.backline[backupIndex]!;
  roster.frontline[frontSlot] = incoming;
  roster.backline[backupIndex] = null;
  if (!incoming.identityKnown) {
    conflicts.push({
      address,
      code: 'retreat_unknown_backup',
      bindingMode,
      frontSlot,
      backSlot: backupIndex,
      actualInstanceId: incoming.instanceId,
    });
  }
}

/**
 * Resolves frontline/backline rosters and member-instance bindings across a SkillPlan timeline.
 * - Legacy commands default to follow_position semantics.
 * - Bound steps with follow_member verify member identity and flag conflicts instead of silently rebinding.
 * - Unspecified-identity supports can receive ally skills and be swapped, but cannot actively use skills/NPs/explicit cards.
 */
export function resolveSkillPlanTimeline(
  formation: Formation,
  plan: SkillPlan,
  options?: TimelineResolveOptions,
): SkillPlanTimeline {
  const initialRoster = buildFormationRoster(formation, options?.slotMeta);
  const current = cloneRoster(initialRoster);
  const steps: TimelineStepResolution[] = [];
  const allConflicts: RosterConflict[] = [];
  const bindings = options?.bindings ?? {};
  const defaultMode: ActionBindingMode = options?.defaultBindingMode ?? 'follow_position';
  let flatIndex = 0;

  for (let wave = 0; wave < plan.length; wave++) {
    const turns = plan[wave];
    for (let turn = 0; turn < turns.length; turn++) {
      const actions = turns[turn];
      for (let actionIndex = 0; actionIndex < actions.length; actionIndex++) {
        const action = actions[actionIndex];
        const address: StepAddress = { wave, turn, actionIndex, flatIndex: flatIndex++ };
        const key = stepKey(wave, turn, actionIndex);
        const binding = bindings[key];
        const bindingMode: ActionBindingMode = binding?.bindingMode ?? defaultMode;
        const rosterBefore = cloneRoster(current);
        const conflicts: RosterConflict[] = [];

        let actor: MemberInstance | null = null;
        const allyTargets: (MemberInstance | null)[] = [];
        const npActors: (MemberInstance | null)[] = [];
        let swappedFront: MemberInstance | null | undefined;
        let swappedBack: MemberInstance | null | undefined;

        const checkActorIdentity = (
          frontSlot: number,
          resolved: MemberInstance | null,
          expectedId?: string | null,
        ) => {
          if (bindingMode === 'follow_member' && expectedId) {
            if (isRetreated(rosterBefore, expectedId)) {
              conflicts.push({
                address,
                code: 'member_retreated',
                bindingMode,
                frontSlot,
                expectedInstanceId: expectedId,
                actualInstanceId: resolved?.instanceId ?? null,
              });
            } else if (resolved?.instanceId !== expectedId) {
              conflicts.push({
                address,
                code: 'actor_mismatch_after_swap_change',
                bindingMode,
                frontSlot,
                expectedInstanceId: expectedId,
                actualInstanceId: resolved?.instanceId ?? null,
              });
            }
          }
          if (!resolved || !resolved.isOccupied) {
            conflicts.push({
              address,
              code: 'empty_actor_slot',
              bindingMode,
              frontSlot,
              actualInstanceId: resolved?.instanceId ?? null,
            });
          } else if (resolved.isSupport && !resolved.identityKnown) {
            conflicts.push({
              address,
              code: 'unspecified_support_action',
              bindingMode,
              frontSlot,
              actualInstanceId: resolved.instanceId,
            });
          }
        };

        const checkAllyTarget = (targetToken: string, expectedTargetId?: string | null) => {
          if (!['1', '2', '3'].includes(targetToken)) return;
          const frontSlot = Number(targetToken) - 1;
          const target = rosterBefore.frontline[frontSlot] ?? null;
          allyTargets.push(target);
          if (bindingMode === 'follow_member' && expectedTargetId) {
            if (isRetreated(rosterBefore, expectedTargetId)) {
              conflicts.push({
                address,
                code: 'member_retreated',
                bindingMode,
                frontSlot,
                expectedInstanceId: expectedTargetId,
                actualInstanceId: target?.instanceId ?? null,
              });
            } else if (target?.instanceId !== expectedTargetId) {
              conflicts.push({
                address,
                code: 'target_mismatch_after_swap_change',
                bindingMode,
                frontSlot,
                expectedInstanceId: expectedTargetId,
                actualInstanceId: target?.instanceId ?? null,
              });
            }
          }
          // Unspecified-identity support IS allowed to receive skills by position; empty own slot is not.
          if (!target || !target.isOccupied) {
            conflicts.push({
              address,
              code: 'empty_target_slot',
              bindingMode,
              frontSlot,
              actualInstanceId: target?.instanceId ?? null,
            });
          }
        };

        switch (action.type) {
          case 'servantSkill': {
            const frontSlot = skillActorFrontSlot(action.skill);
            actor = frontSlot >= 0 ? (rosterBefore.frontline[frontSlot] ?? null) : null;
            checkActorIdentity(frontSlot, actor, binding?.expectedActorInstanceId);
            for (const targetToken of action.targets) {
              checkAllyTarget(targetToken, binding?.expectedTargetInstanceId);
            }
            break;
          }
          case 'masterSkill':
          case 'commandSpell': {
            if (action.target) {
              checkAllyTarget(action.target, binding?.expectedTargetInstanceId);
            }
            break;
          }
          case 'enemyTarget':
            break;
          case 'orderChange': {
            const frontSlot = Number(action.starting) - 1;
            const backSlot = Number(action.sub) - 1;
            const frontMember = current.frontline[frontSlot] ?? null;
            const backMember = current.backline[backSlot] ?? null;
            swappedFront = frontMember;
            swappedBack = backMember;
            if (!frontMember || !frontMember.isOccupied) {
              conflicts.push({
                address,
                code: 'swap_starting_empty',
                bindingMode,
                frontSlot,
                backSlot,
                actualInstanceId: frontMember?.instanceId ?? null,
              });
            }
            if (!backMember || !backMember.isOccupied) {
              conflicts.push({
                address,
                code: 'swap_target_empty',
                bindingMode,
                frontSlot,
                backSlot,
                actualInstanceId: backMember?.instanceId ?? null,
              });
            } else if (isRetreated(current, backMember.instanceId)) {
              conflicts.push({
                address,
                code: 'swap_member_retreated',
                bindingMode,
                frontSlot,
                backSlot,
                actualInstanceId: backMember.instanceId,
              });
            } else if (frontMember && frontMember.isOccupied) {
              current.frontline[frontSlot] = backMember;
              current.backline[backSlot] = frontMember;
            }
            break;
          }
          case 'attack': {
            const seenNpInstances = new Set<string>();
            for (let npIndex = 0; npIndex < action.nps.length; npIndex++) {
              const npToken = action.nps[npIndex];
              const frontSlot = npActorFrontSlot(npToken);
              const npMember = frontSlot >= 0 ? (rosterBefore.frontline[frontSlot] ?? null) : null;
              npActors.push(npMember);
              const expectedNpId =
                binding?.expectedNpInstanceIds !== undefined
                  ? (binding.expectedNpInstanceIds[npIndex] ?? null)
                  : action.nps.length === 1
                    ? binding?.expectedActorInstanceId
                    : null;
              checkActorIdentity(frontSlot, npMember, expectedNpId);
              if (npMember && npMember.isOccupied) {
                if (seenNpInstances.has(npMember.instanceId)) {
                  conflicts.push({
                    address,
                    code: 'duplicate_np_same_member',
                    bindingMode,
                    frontSlot,
                    actualInstanceId: npMember.instanceId,
                  });
                }
                seenNpInstances.add(npMember.instanceId);
              }
            }
            if (binding?.explicitCards) {
              for (const card of binding.explicitCards) {
                if (card.kind === 'auto') continue;
                let resolvedCardActor: MemberInstance | null = null;
                let resolvedSlot: number | undefined = card.frontSlot;
                if (card.actorInstanceId) {
                  const foundSlot = findFrontlineIndex(rosterBefore, card.actorInstanceId);
                  if (foundSlot >= 0) {
                    resolvedSlot = foundSlot;
                    resolvedCardActor = rosterBefore.frontline[foundSlot];
                  } else if (isRetreated(rosterBefore, card.actorInstanceId)) {
                    conflicts.push({
                      address,
                      code: 'member_retreated',
                      bindingMode: 'follow_member',
                      expectedInstanceId: card.actorInstanceId,
                      actualInstanceId: null,
                    });
                    continue;
                  } else {
                    conflicts.push({
                      address,
                      code: 'actor_mismatch_after_swap_change',
                      bindingMode: 'follow_member',
                      frontSlot: card.frontSlot,
                      expectedInstanceId: card.actorInstanceId,
                      actualInstanceId:
                        card.frontSlot !== undefined
                          ? (rosterBefore.frontline[card.frontSlot]?.instanceId ?? null)
                          : null,
                    });
                    continue;
                  }
                } else if (card.frontSlot !== undefined) {
                  resolvedCardActor = rosterBefore.frontline[card.frontSlot] ?? null;
                }
                if (!resolvedCardActor || !resolvedCardActor.isOccupied) {
                  conflicts.push({
                    address,
                    code: 'empty_actor_slot',
                    bindingMode,
                    frontSlot: resolvedSlot,
                    actualInstanceId: resolvedCardActor?.instanceId ?? null,
                  });
                } else if (resolvedCardActor.isSupport && !resolvedCardActor.identityKnown) {
                  conflicts.push({
                    address,
                    code: 'unspecified_support_action',
                    bindingMode,
                    frontSlot: resolvedSlot,
                    actualInstanceId: resolvedCardActor.instanceId,
                  });
                }
              }
            }
            break;
          }
        }

        if (binding?.retreatFrontSlot != null) {
          applyNaturalRetreat(current, binding.retreatFrontSlot, address, bindingMode, conflicts);
        }

        const rosterAfter = cloneRoster(current);
        steps.push({
          address,
          key,
          action: structuredClone(action),
          bindingMode,
          rosterBefore,
          rosterAfter,
          actor,
          allyTargets,
          npActors,
          swappedFront,
          swappedBack,
          conflicts,
        });
        allConflicts.push(...conflicts);
      }
    }
  }

  return {
    initialRoster,
    steps,
    finalRoster: cloneRoster(current),
    conflicts: allConflicts,
  };
}

/** Returns the active frontline/backline roster at a specific editor cursor position. */
export function resolveRosterAtCursor(
  formation: Formation,
  plan: SkillPlan,
  cursor: { wave: number; turn: number; actionIndex: number },
  options?: TimelineResolveOptions,
): RosterSnapshot {
  const timeline = resolveSkillPlanTimeline(formation, plan, options);
  const exact = timeline.steps.find(
    (step) =>
      step.address.wave === cursor.wave &&
      step.address.turn === cursor.turn &&
      step.address.actionIndex === cursor.actionIndex,
  );
  if (exact) return cloneRoster(exact.rosterBefore);

  // If cursor is at the end of a turn/wave/plan, take the rosterAfter of the latest prior step.
  let latest: TimelineStepResolution | null = null;
  for (const step of timeline.steps) {
    const beforeCursor =
      step.address.wave < cursor.wave ||
      (step.address.wave === cursor.wave && step.address.turn < cursor.turn) ||
      (step.address.wave === cursor.wave &&
        step.address.turn === cursor.turn &&
        step.address.actionIndex < cursor.actionIndex);
    if (beforeCursor) latest = step;
  }
  return latest ? cloneRoster(latest.rosterAfter) : cloneRoster(timeline.initialRoster);
}

/** Captures follow_member bindings from an existing resolved timeline for conflict detection across edits. */
export function captureMemberBindingsFromTimeline(
  timeline: SkillPlanTimeline,
): Record<string, StepActionBinding> {
  const bindings: Record<string, StepActionBinding> = {};
  for (const step of timeline.steps) {
    if (step.action.type === 'servantSkill') {
      bindings[step.key] = {
        bindingMode: 'follow_member',
        expectedActorInstanceId: step.actor?.instanceId ?? null,
        expectedTargetInstanceId: step.allyTargets[0]?.instanceId ?? null,
      };
    } else if (step.action.type === 'masterSkill' || step.action.type === 'commandSpell') {
      if (step.allyTargets[0]) {
        bindings[step.key] = {
          bindingMode: 'follow_member',
          expectedTargetInstanceId: step.allyTargets[0].instanceId,
        };
      }
    } else if (step.action.type === 'attack' && step.npActors.length > 0) {
      const npIds = step.npActors.map((member) => member?.instanceId ?? null);
      bindings[step.key] = {
        bindingMode: 'follow_member',
        expectedNpInstanceIds: npIds,
        ...(npIds.length === 1 ? { expectedActorInstanceId: npIds[0] } : {}),
      };
    }
  }
  return bindings;
}

/**
 * Deletes an orderChange (or any action) and re-evaluates the timeline.
 * Under follow_member mode, steps previously pointing to a swapped-in member report conflicts
 * instead of silently changing to the un-swapped frontline servant.
 */
export function analyzeOrderChangeDeletion(
  formation: Formation,
  plan: SkillPlan,
  deleteAt: { wave: number; turn: number; actionIndex: number },
  options?: {
    slotMeta?: PartySlotMeta[] | null;
    mode?: ActionBindingMode;
    existingBindings?: Record<string, StepActionBinding>;
  },
): {
  updatedPlan: SkillPlan;
  updatedBindings: Record<string, StepActionBinding>;
  timeline: SkillPlanTimeline;
  conflicts: RosterConflict[];
} {
  const mode: ActionBindingMode = options?.mode ?? 'follow_member';
  const beforeTimeline = resolveSkillPlanTimeline(formation, plan, {
    slotMeta: options?.slotMeta,
    bindings: options?.existingBindings,
    defaultBindingMode: mode,
  });
  const baseBindings =
    mode === 'follow_member'
      ? {
          ...captureMemberBindingsFromTimeline(beforeTimeline),
          ...(options?.existingBindings ?? {}),
        }
      : { ...(options?.existingBindings ?? {}) };

  const updatedPlan = structuredClone(plan);
  const turnActions = updatedPlan[deleteAt.wave]?.[deleteAt.turn];
  if (!turnActions || deleteAt.actionIndex < 0 || deleteAt.actionIndex >= turnActions.length) {
    throw new Error('invalid_delete_address');
  }
  turnActions.splice(deleteAt.actionIndex, 1);

  const updatedBindings: Record<string, StepActionBinding> = {};
  for (const [key, binding] of Object.entries(baseBindings)) {
    const [w, t, a] = key.split(':').map(Number);
    if (w === deleteAt.wave && t === deleteAt.turn) {
      if (a === deleteAt.actionIndex) continue;
      const nextIndex = a > deleteAt.actionIndex ? a - 1 : a;
      updatedBindings[stepKey(w, t, nextIndex)] = structuredClone(binding);
    } else {
      updatedBindings[key] = structuredClone(binding);
    }
  }

  const timeline = resolveSkillPlanTimeline(formation, updatedPlan, {
    slotMeta: options?.slotMeta,
    bindings: mode === 'follow_member' ? updatedBindings : undefined,
    defaultBindingMode: mode,
  });
  return {
    updatedPlan,
    updatedBindings,
    timeline,
    conflicts: timeline.conflicts,
  };
}

/** Previews affected steps if a specific formation slot's servant is cleared. */
export function analyzeFormationSlotClear(
  formation: Formation,
  plan: SkillPlan,
  slotIndex: number,
  options?: TimelineResolveOptions,
): { clearedFormation: Formation; timeline: SkillPlanTimeline; affectedSteps: TimelineStepResolution[] } {
  const clearedFormation = structuredClone(formation);
  clearedFormation.slots[slotIndex].svtId = null;
  const timeline = resolveSkillPlanTimeline(clearedFormation, plan, options);
  const affectedSteps = timeline.steps.filter((step) => step.conflicts.length > 0);
  return { clearedFormation, timeline, affectedSteps };
}
