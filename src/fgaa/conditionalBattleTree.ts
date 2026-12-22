import {
  CONDITIONAL_BATTLE_VERSION,
  DEFAULT_CARD_PREFERENCES,
  computeTurnWaveFlow,
  formatWaveList,
  narrowWaveSetByCondition,
  resolveEffectiveMaxWaves,
  type BranchWaveInfo,
  type CardPickSelection,
  type CardSlotRequirement,
  type ConditionalBattlePlan,
  type ConditionalBranchInstruction,
  type ConditionalBranchMerge,
  type ConditionalBranchRoute,
  type ConditionalBranchTarget,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
  type MemberRef,
  type MergeWaveInfo,
  type PickCardsInstruction,
  type TurnWaveFlow,
  type TurnWaveFlowWarning,
  type UnknownBranchHandler,
} from './conditionalBattle';
import {
  convertLinearActionsToConditionalInstructions,
  convertLinearActionsWithStats,
  createDefaultBranchRoute,
  createDefaultBranchTarget,
  createSimplePickCardsInstruction,
  nextConditionalId,
  type LinearConversionOptions,
} from './conditionalBattleEditor';
import type { Action } from './skillPlan';

export { computeTurnWaveFlow, formatWaveList, narrowWaveSetByCondition, resolveEffectiveMaxWaves };
export type {
  BranchWaveInfo,
  ConditionalBranchInstruction,
  ConditionalBranchMerge,
  ConditionalBranchRoute,
  ConditionalBranchTarget,
  MergeWaveInfo,
  TurnWaveFlow,
  TurnWaveFlowWarning,
};

export interface BranchRouterPatch {
  branches: ConditionalBranchTarget[];
  routes: ConditionalBranchRoute[];
  defaultBranchId: string | null;
  onUnknown?: UnknownBranchHandler;
}

export type TreeBranchSegment =
  | { kind: 'branch'; branchInstId: string; branchId: string }
  | { kind: 'merge'; mergeId: string };

export interface TurnBranchRef {
  branchInstId: string;
  branchId: string;
}

export interface TurnBranchEndpoint {
  branchInstId: string;
  branchId: string;
  label: string;
  pathLabel: string;
  convergeTo: string | null;
  depth: number;
  entryWaves: number[];
  exitWaves: number[];
}

export interface StageActionConversionOptions extends LinearConversionOptions {
  pickCardsSlots?: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement];
  pickCardsSelection?: CardPickSelection;
  pickCardsProgram?: PickCardsInstruction;
  expectedNextWave?: boolean;
}

/**
 * Creates a clean canonical 2-branch fork instruction (`Rule 1 -> Branch 1`, `Default -> Branch 2`).
 */
export function createDefaultBranchInstruction(opts?: {
  id?: string;
  branch1Label?: string;
  branch2Label?: string;
}): ConditionalBranchInstruction {
  const b1 = createDefaultBranchTarget(opts?.branch1Label ?? '分支 1');
  const b2 = createDefaultBranchTarget(opts?.branch2Label ?? '分支 2');
  return {
    id: opts?.id ?? nextConditionalId('branch'),
    type: 'branch',
    branches: [b1, b2],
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
    ],
    defaultBranchId: b2.id,
    onUnknown: { policy: 'pause' },
  };
}

// ============================================================================
// Turn-Level Branch Enumeration & Cross-Fork Convergence (Merge) Helpers
// ============================================================================

/**
 * Walks every fork across `turn.actions` and `turn.merges` and returns a flat list of all
 * branch endpoints with human-readable hierarchical `pathLabel`s (e.g. `分支 1 › 分支 1-A`, `分支 2`).
 */
export function collectTurnBranches(
  turn: ConditionalTurnBlock,
  options?: { maxWaves?: number },
): TurnBranchEndpoint[] {
  const out: TurnBranchEndpoint[] = [];
  const waveFlow = computeTurnWaveFlow(turn, options);

  const walk = (
    list: readonly ConditionalInstruction[],
    prefixLabels: readonly string[],
    depth: number,
  ): void => {
    for (const inst of list) {
      if (inst.type === 'branch') {
        for (const b of inst.branches) {
          const label = b.label?.trim() || b.id;
          const nextLabels = [...prefixLabels, label];
          const waveInfo = waveFlow.byBranchKey[`${inst.id}:${b.id}`];
          out.push({
            branchInstId: inst.id,
            branchId: b.id,
            label,
            pathLabel: nextLabels.join(' › '),
            convergeTo: b.convergeTo ?? null,
            depth,
            entryWaves: waveInfo ? [...waveInfo.entryWaves] : [turn.wave],
            exitWaves: waveInfo ? [...waveInfo.exitWaves] : [turn.wave],
          });
          walk(b.actions, nextLabels, depth + 1);
        }
        if (inst.onUnknown?.actions) {
          walk(inst.onUnknown.actions, [...prefixLabels, 'onUnknown'], depth + 1);
        }
      } else if (inst.type === 'followUp') {
        walk(inst.actions, prefixLabels, depth);
        if (inst.fallbackActions) walk(inst.fallbackActions, prefixLabels, depth);
      }
    }
  };

  walk(turn.actions, [], 0);
  for (const merge of turn.merges ?? []) {
    const mergeLabel = merge.label?.trim() || merge.id;
    walk(merge.actions, [mergeLabel], 0);
  }
  return out;
}

function mapTurnBranchTargets(
  list: ConditionalInstruction[],
  fn: (branchInstId: string, target: ConditionalBranchTarget) => ConditionalBranchTarget,
): ConditionalInstruction[] {
  return list.map((inst) => {
    if (inst.type === 'branch') {
      return {
        ...inst,
        branches: inst.branches.map((b) => {
          const updated = fn(inst.id, b);
          return {
            ...updated,
            actions: mapTurnBranchTargets(updated.actions, fn),
          };
        }),
        ...(inst.onUnknown?.actions
          ? {
              onUnknown: {
                ...inst.onUnknown,
                actions: mapTurnBranchTargets(inst.onUnknown.actions, fn),
              },
            }
          : {}),
      };
    }
    if (inst.type === 'followUp') {
      return {
        ...inst,
        actions: mapTurnBranchTargets(inst.actions, fn),
        ...(inst.fallbackActions
          ? { fallbackActions: mapTurnBranchTargets(inst.fallbackActions, fn) }
          : {}),
      };
    }
    return inst;
  });
}

function branchRefKey(branchInstId: string, branchId: string): string {
  return `${branchInstId}\0${branchId}`;
}

/**
 * Creates a new turn-level convergence merge on `turn`, sets `convergeTo = mergeId` onto every
 * selected `(branchInstId, branchId)` across any forks/nesting levels in the turn, and appends
 * the new `ConditionalBranchMerge` to `turn.merges`.
 */
export function createTurnMerge(
  turn: ConditionalTurnBlock,
  sources: readonly TurnBranchRef[],
  label?: string,
): { turn: ConditionalTurnBlock; mergeId: string } {
  const next = structuredClone(turn);
  const sourceKeys = new Set(sources.map((s) => branchRefKey(s.branchInstId, s.branchId)));
  const existingMerges = next.merges ? [...next.merges] : [];
  const mergeId = nextConditionalId('merge');
  const nextLabel = label ?? `收束 ${existingMerges.length + 1}`;

  const wireTarget = (branchInstId: string, target: ConditionalBranchTarget): ConditionalBranchTarget =>
    sourceKeys.has(branchRefKey(branchInstId, target.id))
      ? { ...target, convergeTo: mergeId }
      : target;

  next.actions = mapTurnBranchTargets(next.actions, wireTarget);
  const updatedMerges = existingMerges.map((m) => ({
    ...m,
    actions: mapTurnBranchTargets(m.actions, wireTarget),
  }));
  next.merges = [
    ...updatedMerges,
    {
      id: mergeId,
      label: nextLabel,
      actions: [],
    },
  ];
  return { turn: next, mergeId };
}

/**
 * Updates which branches across the turn converge into `mergeId` (and optionally updates `label`),
 * clearing `convergeTo` on any branch previously pointing to `mergeId` that is no longer selected.
 */
export function updateTurnMergeSources(
  turn: ConditionalTurnBlock,
  mergeId: string,
  sources: readonly TurnBranchRef[],
  label?: string,
): ConditionalTurnBlock {
  const next = structuredClone(turn);
  const mergeIdx = next.merges?.findIndex((m) => m.id === mergeId) ?? -1;
  if (mergeIdx < 0 || !next.merges) {
    return next;
  }

  const sourceKeys = new Set(sources.map((s) => branchRefKey(s.branchInstId, s.branchId)));
  const updateTarget = (
    branchInstId: string,
    target: ConditionalBranchTarget,
    allowWiring: boolean,
  ): ConditionalBranchTarget => {
    if (allowWiring && sourceKeys.has(branchRefKey(branchInstId, target.id))) {
      return { ...target, convergeTo: mergeId };
    }
    if (target.convergeTo === mergeId) {
      const cleaned = { ...target };
      delete cleaned.convergeTo;
      return cleaned;
    }
    return target;
  };

  next.actions = mapTurnBranchTargets(next.actions, (bid, t) => updateTarget(bid, t, true));
  next.merges = next.merges.map((m, idx) => ({
    ...m,
    ...(m.id === mergeId && label !== undefined ? { label } : {}),
    // Strictly forward-only: only merges BEFORE `mergeIdx` may converge into `mergeId`.
    actions: mapTurnBranchTargets(m.actions, (bid, t) => updateTarget(bid, t, idx < mergeIdx)),
  }));
  return next;
}

/**
 * Removes turn-level convergence merge `mergeId` from `turn` and clears `convergeTo` on every
 * branch or earlier merge across the turn that referenced it.
 */
export function removeTurnMerge(
  turn: ConditionalTurnBlock,
  mergeId: string,
): ConditionalTurnBlock {
  const next = structuredClone(turn);
  const clearTarget = (_branchInstId: string, target: ConditionalBranchTarget): ConditionalBranchTarget => {
    if (target.convergeTo !== mergeId) return target;
    const cleaned = { ...target };
    delete cleaned.convergeTo;
    return cleaned;
  };

  next.actions = mapTurnBranchTargets(next.actions, clearTarget);
  if (next.merges) {
    const remaining = next.merges
      .filter((m) => m.id !== mergeId)
      .map((m) => {
        const cleanedMerge: ConditionalBranchMerge = {
          ...m,
          actions: mapTurnBranchTargets(m.actions, clearTarget),
        };
        if (cleanedMerge.convergeTo === mergeId) {
          delete cleanedMerge.convergeTo;
        }
        return cleanedMerge;
      });
    if (remaining.length > 0) {
      next.merges = remaining;
    } else {
      delete next.merges;
    }
  }
  return next;
}

// ============================================================================
// Direct Canonical Tree Path Lookup & Mutations (Zero Duplication)
// ============================================================================

/**
 * Returns the instruction array at `segments` (`[]` = trunk `turn.actions`,
 * `[{ kind: 'merge', mergeId }, ...]` = turn-level merge root + optional nested branches,
 * or `[{ kind: 'branch', branchInstId, branchId }, ...]`). Returns `null` if any segment is missing.
 */
export function getInstructionsAtTreePath(
  turn: ConditionalTurnBlock,
  segments: readonly TreeBranchSegment[],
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
    if (seg.kind !== 'branch') return null;
    const branch = current.find(
      (inst): inst is ConditionalBranchInstruction =>
        inst.id === seg.branchInstId && inst.type === 'branch',
    );
    if (!branch) return null;
    const target = branch.branches.find((b) => b.id === seg.branchId);
    if (!target) return null;
    current = target.actions;
  }
  return current;
}

function mutateBranchChain(
  list: ConditionalInstruction[],
  segments: readonly TreeBranchSegment[],
  segIndex: number,
  mutator: (targetList: ConditionalInstruction[]) => ConditionalInstruction[],
): ConditionalInstruction[] {
  if (segIndex >= segments.length) {
    return mutator(list);
  }
  const seg = segments[segIndex];
  if (seg.kind !== 'branch') return list;

  const branchIdx = list.findIndex(
    (inst) => inst.id === seg.branchInstId && inst.type === 'branch',
  );
  if (branchIdx < 0) return list;

  const branch = list[branchIdx] as ConditionalBranchInstruction;
  const targetIdx = branch.branches.findIndex((b) => b.id === seg.branchId);
  if (targetIdx < 0) return list;

  const nextBranches = branch.branches.map((b, idx) =>
    idx === targetIdx
      ? {
          ...b,
          actions: mutateBranchChain(b.actions, segments, segIndex + 1, mutator),
        }
      : b,
  );

  const nextList = [...list];
  nextList[branchIdx] = {
    ...branch,
    branches: nextBranches,
  };
  return nextList;
}

function mutateTurnAtSegments(
  turn: ConditionalTurnBlock,
  segments: readonly TreeBranchSegment[],
  mutator: (targetList: ConditionalInstruction[]) => ConditionalInstruction[],
): ConditionalTurnBlock {
  const next = structuredClone(turn);
  if (segments[0]?.kind === 'merge') {
    if (!next.merges) return next;
    const mergeId = segments[0].mergeId;
    const mergeIdx = next.merges.findIndex((m) => m.id === mergeId);
    if (mergeIdx < 0) return next;
    next.merges = next.merges.map((m, idx) =>
      idx === mergeIdx
        ? { ...m, actions: mutateBranchChain(m.actions, segments, 1, mutator) }
        : m,
    );
    return next;
  }
  next.actions = mutateBranchChain(next.actions, segments, 0, mutator);
  return next;
}

/** Inserts an instruction at `cursorIndex` inside `segments`. */
export function insertInstructionAtTreePath(
  turn: ConditionalTurnBlock,
  segments: readonly TreeBranchSegment[],
  cursorIndex: number,
  inst: ConditionalInstruction,
): ConditionalTurnBlock {
  return mutateTurnAtSegments(turn, segments, (list) => {
    const out = [...list];
    const clamped = Math.max(0, Math.min(Math.trunc(cursorIndex), out.length));
    out.splice(clamped, 0, structuredClone(inst));
    return out;
  });
}

/** Removes the instruction at `index` inside `segments`. */
export function removeInstructionAtTreePath(
  turn: ConditionalTurnBlock,
  segments: readonly TreeBranchSegment[],
  index: number,
): ConditionalTurnBlock {
  return mutateTurnAtSegments(turn, segments, (list) => {
    if (index < 0 || index >= list.length) return list;
    return [...list.slice(0, index), ...list.slice(index + 1)];
  });
}

/** Replaces the instruction at `index` inside `segments`. */
export function updateInstructionAtTreePath(
  turn: ConditionalTurnBlock,
  segments: readonly TreeBranchSegment[],
  index: number,
  nextInst: ConditionalInstruction,
): ConditionalTurnBlock {
  return mutateTurnAtSegments(turn, segments, (list) => {
    if (index < 0 || index >= list.length) return list;
    const out = [...list];
    out[index] = structuredClone(nextInst);
    return out;
  });
}

/** Updates a branch node's `branches`, `routes`, and `defaultBranchId` at `(segments, branchIndex)`. */
export function updateBranchRouterAtTreePath(
  turn: ConditionalTurnBlock,
  segments: readonly TreeBranchSegment[],
  branchIndex: number,
  patch: BranchRouterPatch,
): ConditionalTurnBlock {
  const mergeIndexById = new Map((turn.merges ?? []).map((m, idx) => [m.id, idx]));
  const minMergeIndex =
    segments[0]?.kind === 'merge' ? (mergeIndexById.get(segments[0].mergeId) ?? -1) : -1;

  return mutateTurnAtSegments(turn, segments, (list) => {
    const existing = list[branchIndex];
    if (!existing || existing.type !== 'branch') return list;
    const nextBranches = structuredClone(patch.branches).map((b) => {
      if (typeof b.convergeTo === 'string') {
        const targetIdx = mergeIndexById.get(b.convergeTo);
        if (targetIdx === undefined || targetIdx <= minMergeIndex) {
          const cleaned = { ...b };
          delete cleaned.convergeTo;
          return cleaned;
        }
      }
      return b;
    });
    const validIds = new Set(nextBranches.map((b) => b.id));
    const fallbackId = nextBranches[0]?.id ?? null;
    const nextRoutes: ConditionalBranchRoute[] = [];
    for (const rawRoute of patch.routes) {
      const targetBranchId = validIds.has(rawRoute.targetBranchId)
        ? rawRoute.targetBranchId
        : fallbackId;
      if (!targetBranchId) continue;
      nextRoutes.push({
        id: rawRoute.id,
        when: structuredClone(rawRoute.when),
        targetBranchId,
      });
    }
    const nextDefaultId =
      patch.defaultBranchId && validIds.has(patch.defaultBranchId)
        ? patch.defaultBranchId
        : null;
    const out = [...list];
    out[branchIndex] = {
      ...existing,
      branches: nextBranches,
      routes: nextRoutes,
      defaultBranchId: nextDefaultId,
      ...(patch.onUnknown !== undefined ? { onUnknown: structuredClone(patch.onUnknown) } : {}),
    };
    return out;
  });
}

// ============================================================================
// Stage Action <-> Conditional Instruction Bridge
// ============================================================================

/**
 * Converts a single FGA stage `Action` into a `ConditionalInstruction`.
 * When `action.type === 'attack'` and `options.pickCardsSlots` is provided, uses those
 * exact 3 custom card-pick slots instead of standard NP + Auto slots.
 */
export function stageActionToConditionalInstruction(
  action: Action,
  options?: StageActionConversionOptions,
): ConditionalInstruction | null {
  if (action.type === 'attack' && options?.pickCardsProgram) {
    const cloned = structuredClone(options.pickCardsProgram);
    if (options.expectedNextWave !== undefined) cloned.expectedNextWave = options.expectedNextWave;
    return cloned;
  }
  if (action.type === 'attack' && options?.pickCardsSelection) {
    return createSimplePickCardsInstruction(options.pickCardsSelection.slots, {
      id: options.idPrefix ? `${options.idPrefix}-1` : nextConditionalId('pickCards'),
      preferences: options.pickCardsSelection.preferences ?? [...DEFAULT_CARD_PREFERENCES],
      chainGoal: options.pickCardsSelection.chainGoal,
      expectedNextWave: options.expectedNextWave,
    });
  }
  if (action.type === 'attack' && options?.pickCardsSlots) {
    return createSimplePickCardsInstruction(options.pickCardsSlots, {
      id: options.idPrefix ? `${options.idPrefix}-1` : nextConditionalId('pickCards'),
      preferences: [...DEFAULT_CARD_PREFERENCES],
      expectedNextWave: options.expectedNextWave,
    });
  }
  const converted = convertLinearActionsToConditionalInstructions([action], options);
  const first = converted[0] ?? null;
  if (first && first.type === 'pickCards' && options?.expectedNextWave !== undefined) {
    return { ...first, expectedNextWave: options.expectedNextWave };
  }
  return first;
}

function resolveMemberRefFrontSlot(
  ref: MemberRef | null | undefined,
  slotOrder?: readonly string[],
): 1 | 2 | 3 | null {
  if (!ref) return null;
  if (ref.kind === 'frontSlot') return ref.slot;
  if (ref.kind === 'instance') {
    if (slotOrder) {
      const idx = slotOrder.indexOf(ref.instanceId);
      if (idx >= 0 && idx < 3) return (idx + 1) as 1 | 2 | 3;
      return null;
    }
    const m = /^slot-([1-3])$/.exec(ref.instanceId);
    if (m) return Number(m[1]) as 1 | 2 | 3;
  }
  return null;
}

function resolveMemberRefBackSlot(
  ref: MemberRef | null | undefined,
  slotOrder?: readonly string[],
): 1 | 2 | 3 | null {
  if (!ref || ref.kind !== 'instance') return null;
  if (slotOrder) {
    const idx = slotOrder.indexOf(ref.instanceId);
    if (idx >= 3 && idx < 6) return (idx - 2) as 1 | 2 | 3;
    return null;
  }
  const m = /^slot-([4-6])$/.exec(ref.instanceId);
  if (m) return (Number(m[1]) - 3) as 1 | 2 | 3;
  return null;
}

function instToStageActionWithOrder(
  inst: ConditionalInstruction,
  slotOrder?: string[],
): Action | null {
  switch (inst.type) {
    case 'useSkill': {
      const actorSlot = resolveMemberRefFrontSlot(inst.actor, slotOrder);
      if (actorSlot === null) return null;
      const skill = 'abcdefghi'[(actorSlot - 1) * 3 + (inst.skillSlot - 1)];
      if (!skill) return null;
      const targets: string[] = [];
      const targetSlot = resolveMemberRefFrontSlot(inst.target, slotOrder);
      if (targetSlot !== null) targets.push(String(targetSlot));
      if (inst.choice) targets.push(inst.choice);
      return { type: 'servantSkill', skill, targets };
    }
    case 'masterSkill': {
      const skill = 'jkl'[inst.skillSlot - 1];
      if (!skill) return null;
      const targetSlot = resolveMemberRefFrontSlot(inst.target, slotOrder);
      return {
        type: 'masterSkill',
        skill,
        target: targetSlot !== null ? String(targetSlot) : null,
      };
    }
    case 'switchTarget': {
      if (inst.strategy !== 'slot' || !inst.enemySlot) return null;
      return { type: 'enemyTarget', target: String(inst.enemySlot) };
    }
    case 'orderChange': {
      const startSlot = resolveMemberRefFrontSlot(inst.starting, slotOrder);
      const subSlot = resolveMemberRefBackSlot(inst.sub, slotOrder);
      if (startSlot === null || subSlot === null) return null;
      if (slotOrder) {
        const fIdx = startSlot - 1;
        const bIdx = subSlot + 2;
        const tmp = slotOrder[fIdx];
        slotOrder[fIdx] = slotOrder[bIdx];
        slotOrder[bIdx] = tmp;
      }
      return {
        type: 'orderChange',
        starting: String(startSlot),
        sub: String(subSlot),
      };
    }
    case 'pickCards': {
      const representativeSlots =
        inst.defaultPick.kind === 'pick'
          ? inst.defaultPick.pick.slots
          : inst.rules?.[0]?.pick.slots ?? [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }];
      const nps: string[] = [];
      let cardsBeforeNP = 0;
      let seenNp = false;
      for (const s of representativeSlots) {
        if (s.kind === 'np') {
          seenNp = true;
          const slot = resolveMemberRefFrontSlot(s.member, slotOrder);
          if (slot !== null) {
            const npToken = '456'[slot - 1];
            if (npToken && !nps.includes(npToken)) nps.push(npToken);
          }
        } else if (!seenNp) {
          cardsBeforeNP++;
        }
      }
      return {
        type: 'attack',
        nps,
        cardsBeforeNP: seenNp ? Math.min(2, cardsBeforeNP) : 0,
      };
    }
    default:
      return null;
  }
}

/**
 * Best-effort reverse conversion from a `ConditionalInstruction` to a linear stage `Action`
 * for stage visual previews and timeline chip rendering.
 */
export function conditionalInstructionToStageAction(inst: ConditionalInstruction): Action | null {
  return instToStageActionWithOrder(inst);
}

/**
 * Finds the first branch path anywhere in `turn` (searching `turn.actions` first, then
 * `turn.merges` in order) whose endpoint has `convergeTo === mergeId`, returning the
 * exact prefix of instructions executed before entering `mergeId`.
 */
function findFirstConvergingPrefixInstructions(
  turn: ConditionalTurnBlock,
  mergeId: string,
  visitedMerges = new Set<string>(),
): ConditionalInstruction[] | null {
  if (visitedMerges.has(mergeId)) return null;
  visitedMerges.add(mergeId);

  const searchList = (
    list: readonly ConditionalInstruction[],
    prefix: readonly ConditionalInstruction[],
  ): ConditionalInstruction[] | null => {
    const acc = [...prefix];
    for (const inst of list) {
      if (inst.type === 'branch') {
        for (const b of inst.branches) {
          if (b.convergeTo === mergeId) {
            return [...acc, ...b.actions];
          }
          const nested = searchList(b.actions, acc);
          if (nested) return nested;
        }
      } else {
        acc.push(inst);
      }
    }
    return null;
  };

  const fromTrunk = searchList(turn.actions, []);
  if (fromTrunk) return fromTrunk;

  for (const prevMerge of turn.merges ?? []) {
    if (prevMerge.id === mergeId) break;
    if (prevMerge.convergeTo === mergeId) {
      const prevPrefix =
        findFirstConvergingPrefixInstructions(turn, prevMerge.id, visitedMerges) ?? [];
      return [...prevPrefix, ...prevMerge.actions];
    }
    const nestedInPrev = searchList(prevMerge.actions, []);
    if (nestedInPrev) {
      const prevPrefix =
        findFirstConvergingPrefixInstructions(turn, prevMerge.id, visitedMerges) ?? [];
      return [...prevPrefix, ...nestedInPrev];
    }
  }
  return null;
}

/**
 * Flattens the active path from trunk down through `segments` up to `cursorIndex` into
 * linear `Action[]`, tracking mid-path `orderChange` swaps so `useBattleVisualContext`
 * previews the exact frontline roster, buffs, and enemy target of the active branch/merge.
 * When segment 0 is `{ kind: 'merge', mergeId }`, prefixes with the first converging source
 * branch's full path actions so stage preview reflects pre-merge swaps across any fork depth.
 */
export function flattenTreePathToLinearActions(
  turn: ConditionalTurnBlock,
  segments: readonly TreeBranchSegment[],
  cursorIndex?: number,
): Action[] {
  const result: Action[] = [];
  const slotOrder = ['slot-1', 'slot-2', 'slot-3', 'slot-4', 'slot-5', 'slot-6'];
  let current: ConditionalInstruction[] = turn.actions;
  let startIdx = 0;

  if (segments[0]?.kind === 'merge') {
    const mergeId = segments[0].mergeId;
    const merge = turn.merges?.find((m) => m.id === mergeId);
    if (!merge) return result;
    const prefix = findFirstConvergingPrefixInstructions(turn, mergeId) ?? [];
    for (const preInst of prefix) {
      const mapped = instToStageActionWithOrder(preInst, slotOrder);
      if (mapped) result.push(mapped);
    }
    current = merge.actions;
    startIdx = 1;
  }

  for (let s = startIdx; s < segments.length; s++) {
    const seg = segments[s];
    if (seg.kind !== 'branch') return result;

    const branchIdx = current.findIndex(
      (inst) => inst.id === seg.branchInstId && inst.type === 'branch',
    );
    if (branchIdx < 0) return result;

    for (let i = 0; i < branchIdx; i++) {
      const mapped = instToStageActionWithOrder(current[i], slotOrder);
      if (mapped) result.push(mapped);
    }

    const branch = current[branchIdx] as ConditionalBranchInstruction;
    const target = branch.branches.find((b) => b.id === seg.branchId);
    if (!target) return result;
    current = target.actions;
  }

  const end =
    cursorIndex === undefined
      ? current.length
      : Math.max(0, Math.min(Math.trunc(cursorIndex), current.length));
  for (let i = 0; i < end; i++) {
    const mapped = instToStageActionWithOrder(current[i], slotOrder);
    if (mapped) result.push(mapped);
  }

  return result;
}

/**
 * Promotes a linear turn's existing `Action[]` into a `ConditionalTurnBlock` trunk when
 * the user inserts their first branch fork or custom card-pick attack on `(wave1, turn1)`.
 * If a conditional turn for `(wave1, turn1)` already exists, returns it untouched.
 */
export function promoteLinearTurnToConditional(
  plan: ConditionalBattlePlan | null,
  wave1: number,
  turn1: number,
  linearActions: readonly Action[],
  options?: LinearConversionOptions,
): { plan: ConditionalBattlePlan; turnIndex: number; skippedCommandSpells: number } {
  const wave = Number.isSafeInteger(wave1) && wave1 >= 1 ? wave1 : 1;
  const turn = Number.isSafeInteger(turn1) && turn1 >= 1 ? turn1 : 1;

  const nextPlan: ConditionalBattlePlan = plan
    ? structuredClone(plan)
    : { version: CONDITIONAL_BATTLE_VERSION, turns: [] };

  const existingIdx = nextPlan.turns.findIndex((t) => t.wave === wave && t.turn === turn);
  if (existingIdx >= 0) {
    return { plan: nextPlan, turnIndex: existingIdx, skippedCommandSpells: 0 };
  }

  const { instructions, skippedCommandSpells } = convertLinearActionsWithStats(
    linearActions,
    options,
  );

  nextPlan.turns.push({
    id: options?.idPrefix ? `${options.idPrefix}-turn` : nextConditionalId(`w${wave}-t${turn}`),
    wave,
    turn,
    actions: instructions,
  });

  return {
    plan: nextPlan,
    turnIndex: nextPlan.turns.length - 1,
    skippedCommandSpells,
  };
}

export { createDefaultBranchRoute, createDefaultBranchTarget };
