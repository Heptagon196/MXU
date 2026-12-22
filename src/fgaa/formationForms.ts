import {
  captureMemberBindingsFromTimeline,
  resolveSkillPlanTimeline,
  stepKey,
  type RosterConflict,
  type SkillPlanTimeline,
  type StepActionBinding,
} from './actionRoster';
import {
  readConditionalBattlePlan,
  type ConditionalBattlePlan,
  type ConditionalInstruction,
} from './conditionalBattle';
import {
  pickDefaultCatalogChoice,
  type CatalogEntry,
  type CatalogSkillChoice,
} from './chaldeaCatalog';
import type { Formation, FormationSlot } from './formation';
import type { PartySlotMeta } from './partyEditorConfig';
import type { Action, SkillPlan } from './skillPlan';

export interface ServantFormDescriptor {
  /** 0 = base form; positive ID = alternate/transformed form (e.g. Mash Ortinax/Paladin, Olga Marie forms). */
  formId: number;
  label: string;
  portrait: string | null;
  rarity: number | null;
  cost: number | null;
  defaultLimitCount: number | null;
  skillIds: [number | null, number | null, number | null];
  tdId: number | null;
}

export interface FormFieldDiff<T> {
  before: T;
  after: T;
  changed: boolean;
}

export interface FormSwitchPreview {
  fromFormId: number | null;
  toFormId: number;
  targetLabel: string;
  /** Form switching in editor NEVER modifies in-game servant form. */
  offlineOnly: true;
  portrait: FormFieldDiff<string | null>;
  rarity: FormFieldDiff<number | null>;
  cost: FormFieldDiff<number | null>;
  limitCount: FormFieldDiff<number | null>;
  skills: {
    slotIndex: 0 | 1 | 2;
    beforeId: number | null;
    afterId: number | null;
    changed: boolean;
  }[];
  np: FormFieldDiff<number | null>;
  hasAnyChange: boolean;
}

/** Previews portrait, rarity, COST, ascension, skill, and NP version differences for switching forms. */
export function previewFormSwitch(
  slot: FormationSlot,
  currentForm: ServantFormDescriptor | null,
  targetForm: ServantFormDescriptor,
): FormSwitchPreview {
  const portraitBefore = currentForm?.portrait ?? null;
  const rarityBefore = currentForm?.rarity ?? null;
  const costBefore = currentForm?.cost ?? null;
  const limitBefore = slot.limitCount;
  const limitAfter = targetForm.defaultLimitCount ?? slot.limitCount;

  const skills: FormSwitchPreview['skills'] = ([0, 1, 2] as const).map((slotIndex) => {
    const beforeId = slot.skillIds?.[slotIndex] ?? currentForm?.skillIds[slotIndex] ?? null;
    const afterId = targetForm.skillIds[slotIndex] ?? null;
    return { slotIndex, beforeId, afterId, changed: beforeId !== afterId };
  });

  const npBefore = slot.tdId ?? currentForm?.tdId ?? null;
  const npAfter = targetForm.tdId ?? null;

  const portrait = { before: portraitBefore, after: targetForm.portrait, changed: portraitBefore !== targetForm.portrait };
  const rarity = { before: rarityBefore, after: targetForm.rarity, changed: rarityBefore !== targetForm.rarity };
  const cost = { before: costBefore, after: targetForm.cost, changed: costBefore !== targetForm.cost };
  const limitCount = { before: limitBefore, after: limitAfter, changed: limitBefore !== limitAfter };
  const np = { before: npBefore, after: npAfter, changed: npBefore !== npAfter };

  const hasAnyChange =
    slot.transformId !== targetForm.formId ||
    portrait.changed ||
    rarity.changed ||
    cost.changed ||
    limitCount.changed ||
    skills.some((s) => s.changed) ||
    np.changed;

  return {
    fromFormId: slot.transformId ?? null,
    toFormId: targetForm.formId,
    targetLabel: targetForm.label,
    offlineOnly: true,
    portrait,
    rarity,
    cost,
    limitCount,
    skills,
    np,
    hasAnyChange,
  };
}

/**
 * Atomically applies ascension, skill versions, and NP version for targetForm while preserving
 * compatible growth, CE, identity, and unknown fields. Keeps validFormation() intact.
 */
export function applyFormSwitch(
  slot: FormationSlot,
  targetForm: ServantFormDescriptor,
): FormationSlot {
  if (!Number.isSafeInteger(targetForm.formId) || targetForm.formId < 0) {
    throw new Error('invalid_form_id');
  }
  const next = structuredClone(slot);
  next.transformId = targetForm.formId;
  if (
    targetForm.defaultLimitCount !== null &&
    Number.isSafeInteger(targetForm.defaultLimitCount) &&
    targetForm.defaultLimitCount >= 0 &&
    targetForm.defaultLimitCount <= 4
  ) {
    next.limitCount = targetForm.defaultLimitCount;
  }
  next.skillIds = [
    targetForm.skillIds[0] ?? null,
    targetForm.skillIds[1] ?? null,
    targetForm.skillIds[2] ?? null,
  ];
  next.tdId = targetForm.tdId ?? null;
  return next;
}

/**
 * Read-only view resolver on open: explicit imported skill/NP/transform versions take precedence
 * without mutating or auto-backfilling the slot.
 */
export function resolveDisplayedFormVersions(
  slot: FormationSlot,
  defaultForm: ServantFormDescriptor | null,
): {
  transformId: number | null;
  skillIds: [number | null, number | null, number | null];
  tdId: number | null;
  usedExplicitImport: boolean;
} {
  const hasExplicitTransform = slot.transformId !== null && slot.transformId !== undefined;
  const hasExplicitSkills = Array.isArray(slot.skillIds) && slot.skillIds.some((id) => id !== null);
  const hasExplicitNp = slot.tdId !== null && slot.tdId !== undefined;
  return {
    transformId: hasExplicitTransform ? (slot.transformId ?? null) : (defaultForm?.formId ?? null),
    skillIds: [
      slot.skillIds?.[0] ?? defaultForm?.skillIds[0] ?? null,
      slot.skillIds?.[1] ?? defaultForm?.skillIds[1] ?? null,
      slot.skillIds?.[2] ?? defaultForm?.skillIds[2] ?? null,
    ],
    tdId: hasExplicitNp ? (slot.tdId ?? null) : (defaultForm?.tdId ?? null),
    usedExplicitImport: hasExplicitTransform || hasExplicitSkills || hasExplicitNp,
  };
}

export function defaultSkillsFromCatalogEntry(
  entry: CatalogEntry | undefined,
): [number | null, number | null, number | null] {
  if (!entry?.skillChoices || entry.skillChoices.length === 0) return [null, null, null];
  const pickForSlot = (slotNum: 1 | 2 | 3): number | null => {
    const candidates = entry.skillChoices!.filter((c) => c.slot === slotNum);
    return pickDefaultCatalogChoice(candidates)?.id ?? null;
  };
  return [pickForSlot(1), pickForSlot(2), pickForSlot(3)];
}

export function defaultNpFromCatalogEntry(entry: CatalogEntry | undefined): number | null {
  if (!entry?.npChoices || entry.npChoices.length === 0) return null;
  return pickDefaultCatalogChoice(entry.npChoices)?.id ?? null;
}

/**
 * Formats a skill/NP version option label with localized server-default / unreleased tags.
 * Unreleased versions take the `unreleased` suffix even if also marked as fallback default.
 */
export function formatVersionChoiceLabel(
  choice: Pick<CatalogSkillChoice, 'releasedInRegion' | 'isRegionDefault'>,
  baseLabel: string,
  tags: { regionDefault: string; unreleased: string },
): string {
  if (choice.releasedInRegion === false) {
    return `${baseLabel} · ${tags.unreleased}`;
  }
  if (choice.isRegionDefault === true) {
    return `${baseLabel} · ${tags.regionDefault}`;
  }
  return baseLabel;
}

/**
 * Populates a slot's `skillIds` and `tdId` from a catalog entry's region-aware defaults.
 * When `onlyUnconfirmed` is true (default), only `null` fields are filled so explicit user
 * selections are never overwritten.
 */
export function applyRegionDefaultVersionsToSlot(
  slot: FormationSlot,
  entry: CatalogEntry | undefined,
  options?: { onlyUnconfirmed?: boolean },
): { slot: FormationSlot; changed: boolean } {
  const onlyUnconfirmed = options?.onlyUnconfirmed ?? true;
  if (!entry) return { slot, changed: false };
  const defaultSkills = defaultSkillsFromCatalogEntry(entry);
  const defaultNp = defaultNpFromCatalogEntry(entry);
  const next = structuredClone(slot);
  const currentSkills: [number | null, number | null, number | null] = [
    next.skillIds?.[0] ?? null,
    next.skillIds?.[1] ?? null,
    next.skillIds?.[2] ?? null,
  ];
  let changed = false;
  for (let i = 0; i < 3; i += 1) {
    const candidate = defaultSkills[i];
    if (candidate === null) continue;
    if (onlyUnconfirmed) {
      if (currentSkills[i] === null) {
        currentSkills[i] = candidate;
        changed = true;
      }
    } else if (currentSkills[i] !== candidate) {
      currentSkills[i] = candidate;
      changed = true;
    }
  }
  if (changed) {
    next.skillIds = currentSkills;
  }
  if (defaultNp !== null) {
    const currentTd = next.tdId ?? null;
    if (onlyUnconfirmed) {
      if (currentTd === null) {
        next.tdId = defaultNp;
        changed = true;
      }
    } else if (currentTd !== defaultNp) {
      next.tdId = defaultNp;
      changed = true;
    }
  }
  return { slot: changed ? next : slot, changed };
}

/**
 * Builds offline ServantFormDescriptor options from loaded Chaldea catalog entries for a slot.
 * Returns [] when no servant is assigned; returns 2+ forms when transformId / multi-form metadata exists.
 */
export function buildFormDescriptorsFromCatalog(
  slot: FormationSlot,
  entries: Record<string, CatalogEntry | undefined>,
  labels?: { baseLabel?: string; transformedLabel?: string },
): ServantFormDescriptor[] {
  if (!slot.svtId) return [];
  const baseEntry = entries[`servant:${slot.svtId}`];
  const baseForm: ServantFormDescriptor = {
    formId: 0,
    label: labels?.baseLabel ?? baseEntry?.name ?? `ID ${slot.svtId}`,
    portrait: baseEntry?.icon ?? null,
    rarity: baseEntry?.rarity ?? null,
    cost: baseEntry?.cost ?? null,
    defaultLimitCount: slot.limitCount ?? null,
    skillIds: defaultSkillsFromCatalogEntry(baseEntry),
    tdId: defaultNpFromCatalogEntry(baseEntry),
  };

  const formIds = new Set<number>();
  const forms: ServantFormDescriptor[] = [baseForm];
  formIds.add(0);

  const candidateTransformIds = [baseEntry?.transformId, slot.transformId].filter(
    (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
  );
  for (const tid of candidateTransformIds) {
    if (formIds.has(tid)) continue;
    formIds.add(tid);
    const altEntry = entries[`servant:${tid}`];
    forms.push({
      formId: tid,
      label: altEntry?.name ?? `${labels?.transformedLabel ?? 'Transformed'} · ID ${tid}`,
      portrait: altEntry?.icon ?? null,
      rarity: altEntry?.rarity ?? baseEntry?.rarity ?? null,
      cost: altEntry?.cost ?? baseEntry?.cost ?? null,
      defaultLimitCount: slot.limitCount ?? null,
      skillIds: defaultSkillsFromCatalogEntry(altEntry),
      tdId: defaultNpFromCatalogEntry(altEntry),
    });
  }

  return forms;
}

// ============================================================================
// Mystic Code Clear Impact Analysis & Atomic Removal
// ============================================================================

export type MysticCodePlanAction =
  | { type: 'masterSkill'; skill: string; target: string | null }
  | { type: 'orderChange'; starting: string; sub: string };

export interface AffectedMysticCodeAction {
  scope: 'main' | 'extra';
  extraLabel?: string;
  wave: number;
  turn: number;
  actionIndex: number;
  action: MysticCodePlanAction;
}

export interface MysticCodeClearImpact {
  affectedMainActions: AffectedMysticCodeAction[];
  affectedExtraActions: AffectedMysticCodeAction[];
  affectedConditionalIds: string[];
  totalAffectedCount: number;
  rosterConflictsAfterRemoval: RosterConflict[];
  simulationRequiresMysticCode: true;
}

export interface MysticCodeClearUndoSnapshot {
  formation: Formation;
  plan: SkillPlan;
  extraTurnPlans: { label: string; plan: SkillPlan }[];
  conditionalBattle: ConditionalBattlePlan | null;
}

export interface MysticCodeClearResult {
  before: MysticCodeClearUndoSnapshot;
  after: MysticCodeClearUndoSnapshot;
  removedCount: number;
  recalculatedTimeline: SkillPlanTimeline;
  rosterConflicts: RosterConflict[];
  simulationRequiresMysticCode: true;
}

function collectMysticActionsFromPlan(
  plan: SkillPlan,
  scope: 'main' | 'extra',
  extraLabel?: string,
): AffectedMysticCodeAction[] {
  const out: AffectedMysticCodeAction[] = [];
  for (let wave = 0; wave < plan.length; wave++) {
    for (let turn = 0; turn < plan[wave].length; turn++) {
      const actions = plan[wave][turn];
      for (let actionIndex = 0; actionIndex < actions.length; actionIndex++) {
        const action = actions[actionIndex];
        if (action.type === 'orderChange') {
          out.push({
            scope,
            ...(extraLabel ? { extraLabel } : {}),
            wave,
            turn,
            actionIndex,
            action: { type: 'orderChange', starting: action.starting, sub: action.sub },
          });
        } else if (action.type === 'masterSkill') {
          out.push({
            scope,
            ...(extraLabel ? { extraLabel } : {}),
            wave,
            turn,
            actionIndex,
            action: { type: 'masterSkill', skill: action.skill, target: action.target },
          });
        }
      }
    }
  }
  return out;
}

function isMysticConditionalInst(inst: ConditionalInstruction): boolean {
  return (
    inst.type === 'masterSkill' ||
    inst.type === 'orderChange' ||
    (inst.type === 'shuffle' && inst.skillSource === 'master')
  );
}

function collectMysticConditionalIds(list: ConditionalInstruction[], out: string[]): void {
  for (const inst of list) {
    if (isMysticConditionalInst(inst)) {
      out.push(inst.id);
    } else if (inst.type === 'branch') {
      inst.branches.forEach((b) => collectMysticConditionalIds(b.actions, out));
      if (inst.onUnknown?.actions) collectMysticConditionalIds(inst.onUnknown.actions, out);
    } else if (inst.type === 'pickCards' && inst.onUnknown?.actions) {
      collectMysticConditionalIds(inst.onUnknown.actions, out);
    } else if (inst.type === 'followUp') {
      collectMysticConditionalIds(inst.actions, out);
      if (inst.fallbackActions) collectMysticConditionalIds(inst.fallbackActions, out);
    }
  }
}

function stripMysticConditionalList(list: ConditionalInstruction[]): ConditionalInstruction[] {
  const next: ConditionalInstruction[] = [];
  for (const inst of list) {
    if (isMysticConditionalInst(inst)) continue;
    const copy = structuredClone(inst);
    if (copy.type === 'branch') {
      copy.branches = copy.branches.map((b) => ({ ...b, actions: stripMysticConditionalList(b.actions) }));
      if (copy.onUnknown?.actions) {
        copy.onUnknown.actions = stripMysticConditionalList(copy.onUnknown.actions);
      }
    } else if (copy.type === 'pickCards' && copy.onUnknown?.actions) {
      copy.onUnknown.actions = stripMysticConditionalList(copy.onUnknown.actions);
    } else if (copy.type === 'followUp') {
      copy.actions = stripMysticConditionalList(copy.actions);
      if (copy.fallbackActions) copy.fallbackActions = stripMysticConditionalList(copy.fallbackActions);
    }
    next.push(copy);
  }
  return next;
}

function stripMysticFromPlanWithBindings(
  plan: SkillPlan,
  beforeBindings: Record<string, StepActionBinding>,
): { nextPlan: SkillPlan; nextBindings: Record<string, StepActionBinding> } {
  const nextBindings: Record<string, StepActionBinding> = {};
  const nextPlan: SkillPlan = plan.map((wave, w) =>
    wave.map((turn, t) => {
      const kept: Action[] = [];
      for (let a = 0; a < turn.length; a++) {
        const action = turn[a];
        if (action.type === 'masterSkill' || action.type === 'orderChange') continue;
        const oldKey = stepKey(w, t, a);
        const newKey = stepKey(w, t, kept.length);
        if (beforeBindings[oldKey]) {
          nextBindings[newKey] = structuredClone(beforeBindings[oldKey]);
        }
        kept.push(structuredClone(action));
      }
      return kept;
    }),
  );
  return { nextPlan, nextBindings };
}

/** Lists all master skills & order changes across main/extra turns and conditional plans, plus post-removal roster conflicts. */
export function analyzeMysticCodeClear({
  formation,
  plan,
  extraTurnPlans = [],
  conditionalBattle = null,
  slotMeta = null,
}: {
  formation: Formation;
  plan: SkillPlan;
  extraTurnPlans?: { label: string; plan: SkillPlan }[];
  conditionalBattle?: ConditionalBattlePlan | null;
  slotMeta?: PartySlotMeta[] | null;
}): MysticCodeClearImpact {
  const affectedMainActions = collectMysticActionsFromPlan(plan, 'main');
  const affectedExtraActions = extraTurnPlans.flatMap((extra) =>
    collectMysticActionsFromPlan(extra.plan, 'extra', extra.label),
  );
  const affectedConditionalIds: string[] = [];
  const condState = readConditionalBattlePlan(conditionalBattle);
  if (condState.kind === 'ready') {
    condState.value.turns.forEach((turn) => {
      collectMysticConditionalIds(turn.actions, affectedConditionalIds);
      turn.merges?.forEach((m) => collectMysticConditionalIds(m.actions, affectedConditionalIds));
    });
    if (condState.value.groups) {
      Object.values(condState.value.groups).forEach((g) =>
        collectMysticConditionalIds(g.actions, affectedConditionalIds),
      );
    }
  }

  const beforeTimeline = resolveSkillPlanTimeline(formation, plan, { slotMeta });
  const beforeBindings = captureMemberBindingsFromTimeline(beforeTimeline);
  const { nextPlan, nextBindings } = stripMysticFromPlanWithBindings(plan, beforeBindings);
  const afterTimeline = resolveSkillPlanTimeline(formation, nextPlan, {
    slotMeta,
    bindings: nextBindings,
    defaultBindingMode: 'follow_member',
  });

  return {
    affectedMainActions,
    affectedExtraActions,
    affectedConditionalIds,
    totalAffectedCount:
      affectedMainActions.length + affectedExtraActions.length + affectedConditionalIds.length,
    rosterConflictsAfterRemoval: afterTimeline.conflicts,
    simulationRequiresMysticCode: true,
  };
}

/**
 * Atomically clears the mystic code (preserving unknown fields & validFormation()) and removes all
 * master skills & order changes across main/extra turns and conditional battle plans, returning an
 * exact single-undo snapshot and recalculated roster timeline.
 */
export function applyMysticCodeClear({
  formation,
  plan,
  extraTurnPlans = [],
  conditionalBattle = null,
  slotMeta = null,
}: {
  formation: Formation;
  plan: SkillPlan;
  extraTurnPlans?: { label: string; plan: SkillPlan }[];
  conditionalBattle?: ConditionalBattlePlan | null;
  slotMeta?: PartySlotMeta[] | null;
}): MysticCodeClearResult {
  const before: MysticCodeClearUndoSnapshot = {
    formation: structuredClone(formation),
    plan: structuredClone(plan),
    extraTurnPlans: structuredClone(extraTurnPlans),
    conditionalBattle: conditionalBattle ? structuredClone(conditionalBattle) : null,
  };

  const impact = analyzeMysticCodeClear({
    formation,
    plan,
    extraTurnPlans,
    conditionalBattle,
    slotMeta,
  });

  const nextFormation = structuredClone(formation);
  nextFormation.mysticCode = { ...nextFormation.mysticCode, id: null, level: null };

  const beforeTimeline = resolveSkillPlanTimeline(formation, plan, { slotMeta });
  const beforeBindings = captureMemberBindingsFromTimeline(beforeTimeline);
  const { nextPlan, nextBindings } = stripMysticFromPlanWithBindings(plan, beforeBindings);

  const nextExtraTurnPlans = extraTurnPlans.map((extra) => ({
    label: extra.label,
    plan: stripMysticFromPlanWithBindings(extra.plan, {}).nextPlan,
  }));

  let nextConditional: ConditionalBattlePlan | null = conditionalBattle
    ? structuredClone(conditionalBattle)
    : null;
  const condState = readConditionalBattlePlan(nextConditional);
  if (condState.kind === 'ready' && nextConditional) {
    nextConditional.turns = nextConditional.turns.map((turn) => ({
      ...turn,
      actions: stripMysticConditionalList(turn.actions),
      ...(turn.merges
        ? {
            merges: turn.merges.map((m) => ({
              ...m,
              actions: stripMysticConditionalList(m.actions),
            })),
          }
        : {}),
    }));
    if (nextConditional.groups) {
      for (const key of Object.keys(nextConditional.groups)) {
        nextConditional.groups[key] = {
          ...nextConditional.groups[key],
          actions: stripMysticConditionalList(nextConditional.groups[key].actions),
        };
      }
    }
  }

  const recalculatedTimeline = resolveSkillPlanTimeline(nextFormation, nextPlan, {
    slotMeta,
    bindings: nextBindings,
    defaultBindingMode: 'follow_member',
  });

  return {
    before,
    after: {
      formation: nextFormation,
      plan: nextPlan,
      extraTurnPlans: nextExtraTurnPlans,
      conditionalBattle: nextConditional,
    },
    removedCount: impact.totalAffectedCount,
    recalculatedTimeline,
    rosterConflicts: recalculatedTimeline.conflicts,
    simulationRequiresMysticCode: true,
  };
}
