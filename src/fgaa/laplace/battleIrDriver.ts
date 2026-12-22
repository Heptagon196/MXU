import { buildFormationRoster, type RosterSnapshot } from '../actionRoster';
import {
  evaluateConditionalTurn,
  type BattleObservationSnapshot,
  type CardColor,
  type ConditionalBattlePlan,
  type ObservedCard,
  type PickedCardChoice,
  type TurnEvaluationResult,
} from '../conditionalBattle';
import {
  catalogCardsToDeck,
  DEFAULT_FIVE_CARD_DECK,
  remapHandAfterOrderChange,
} from '../handProbability';
import {
  createMedusaPresetHand,
  type HandTesterConfig,
} from '../conditionalBattleEditor';
import type { Formation } from '../formation';
import { buildMedusaSaberConditionalPlan, buildMedusaSaberFormation, buildMedusaSaberPartyEditorConfig } from '../medusaFixture';
import type { PartyEditorConfig } from '../partyEditorConfig';
import { nextSimulationStep, simulationPlan, type SimulationCard } from '../simulationPlan';
import { getLaplaceWorkerClient, type LaplaceWorkerClient } from './laplaceWorkerClient';
import type {
  BattleEnvironmentConfig,
  BattleInputBundle,
  BattleSnapshot,
  BattleStepAction,
} from './types';

function cardTypeToColor(cardType: number): CardColor {
  if (cardType === 1) return 'arts';
  if (cardType === 2) return 'buster';
  if (cardType === 3) return 'quick';
  return 'unknown';
}

function colorToCardType(color: CardColor): number {
  if (color === 'arts') return 1;
  if (color === 'buster') return 2;
  if (color === 'quick') return 3;
  return 0;
}

/** Converts a real headless kernel `BattleSnapshot` into a Phase 3 `BattleObservationSnapshot`. */
export function snapshotToBattleObservation(params: {
  snapshot: BattleSnapshot;
  roster: RosterSnapshot;
  orderChanged?: boolean;
  overrideHand?: ObservedCard[];
  overrideNpUsable?: Record<string, boolean | null>;
}): BattleObservationSnapshot {
  const { snapshot, roster } = params;

  const faceCards = (snapshot.cards ?? []).filter((c) => c.cardIndex !== 'np');
  const cards: ObservedCard[] =
    params.overrideHand ??
    faceCards.slice(0, 5).map((card, pos) => {
      const member = roster.frontline[card.actor];
      return {
        position: pos,
        ownerInstanceId: member?.instanceId ?? null,
        color: cardTypeToColor(card.cardType),
        usable: card.available,
        critRate: card.critRate ?? null,
      };
    });

  const npUsable: Record<string, boolean | null> = {};
  for (let i = 0; i < 3; i++) {
    const member = roster.frontline[i];
    const ally = snapshot.frontline[i];
    if (member) {
      npUsable[member.instanceId] =
        params.overrideNpUsable?.[member.instanceId] ??
        Boolean(ally && ally.np >= 10000 && (ally.npInfo?.available ?? true));
    }
  }
  for (const m of roster.backline) {
    if (m && !(m.instanceId in npUsable)) {
      npUsable[m.instanceId] = params.overrideNpUsable?.[m.instanceId] ?? true;
    }
  }

  return {
    progress: {
      totalTurn: snapshot.turn,
      waveTurn: snapshot.turn,
      wave: snapshot.wave,
      justChangedWave: snapshot.turn === 1,
      stillInPrevWave: false,
      followUpTurn: false,
    },
    roster,
    orderChanged: params.orderChanged ?? false,
    cards,
    npUsable,
    executionLog: {
      executedGroups: {},
      lastBranchHit: {},
      confirmedSkills: {},
      followUpCount: 0,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    },
  };
}

export interface LinearDriverResult {
  completed: boolean;
  won: boolean;
  failed: boolean;
  error?: string;
  sessionId: string;
  finalSnapshot: BattleSnapshot;
  stepsExecuted: number;
  waveSummaries: Array<{
    wave: number;
    turn: number;
    lowDamage: number;
    avgDamage: number;
    highDamage: number;
    npGain: number;
    starsGain: number;
  }>;
}

/**
 * Runs a legacy linear FGA `autoskill_cmd` on the headless Dart Laplace kernel.
 * Automatically picks available face cards when a turn has fewer than 3 NPs.
 */
export async function runLinearPlanOnKernel(params: {
  bundle: BattleInputBundle;
  formation: Formation;
  command: string;
  environment?: Partial<BattleEnvironmentConfig>;
  faceCardPicker?: (snapshot: BattleSnapshot, count: number) => SimulationCard[];
  client?: LaplaceWorkerClient;
  signal?: AbortSignal;
}): Promise<LinearDriverResult> {
  const client = params.client ?? getLaplaceWorkerClient();
  const plan = simulationPlan(params.command);
  await client.initKernel(
    {
      constData: params.bundle.constData,
      mappingData: params.bundle.mappingData,
      classBoards: params.bundle.classBoards,
      grandGraphs: params.bundle.grandGraphs,
    },
    params.signal,
  );
  const created = await client.createSession(
    {
      bundle: params.bundle,
      formation: params.formation,
      environment: params.environment,
    },
    params.signal,
  );

  let snap = created.snapshot;
  let stepsExecuted = 0;
  let error: string | undefined;

  for (let i = 0; i < plan.length; i++) {
    if (params.signal?.aborted) break;
    let decision = nextSimulationStep(plan, i, {
      wave: snap.wave,
      turn: snap.turn,
      finished: snap.finished,
      failed: snap.failed,
    });
    if (decision.kind === 'cards') {
      const picked =
        params.faceCardPicker?.(snap, decision.count) ??
        (snap.cards ?? [])
          .filter((c) => c.cardIndex !== 'np' && c.available)
          .slice(0, decision.count)
          .map((c) => ({
            actor: c.actor,
            card: c.cardIndex as number,
            critical: false,
          }));
      decision = nextSimulationStep(
        plan,
        i,
        { wave: snap.wave, turn: snap.turn, finished: snap.finished, failed: snap.failed },
        picked,
      );
    }
    if (decision.kind === 'complete') break;
    if (decision.kind === 'error') {
      error = decision.code;
      break;
    }
    if (decision.kind !== 'step') {
      error = 'unexpected_decision';
      break;
    }
    const stepAction = convertLegacyStepActionToV2(decision.action);
    const stepRes = await client.step(created.sessionId, stepAction, params.signal);
    snap = stepRes.snapshot;
    stepsExecuted += 1;
    if (snap.finished || snap.failed) break;
  }

  return {
    completed: !error && (snap.finished || stepsExecuted >= plan.length),
    won: snap.won,
    failed: snap.failed || Boolean(error),
    error,
    sessionId: created.sessionId,
    finalSnapshot: snap,
    stepsExecuted,
    waveSummaries: extractWaveSummaries(snap),
  };
}

export interface ConditionalKernelRunResult {
  status: TurnEvaluationResult['status'];
  pauseReason?: string;
  sessionId: string;
  branchHits: Record<string, string>;
  executedKernelActions: BattleStepAction[];
  pickedCards: PickedCardChoice[];
  finalSnapshot: BattleSnapshot;
  lowDamage: number;
  avgDamage: number;
  highDamage: number;
  overkillHits: number;
  npGain: number;
  starsGain: number;
  allyNpAfter: Array<{ instanceId: string; name: string; npPercent: number }>;
}

/**
 * Unified Phase 3 ConditionalBattlePlan driver on the headless Laplace kernel!
 * Hand cards and battle state are observed automatically on demand; supports canonical `branch`
 * routers (`branches`/`routes`/`defaultBranchId` + turn-level DAG `merges`/`convergeTo`),
 * `orderChange` (with slot remapping & post-swap hand update), `useSkill`, `masterSkill`,
 * `switchTarget`, and conditional `pickCards` (`CardPickProgram`).
 */
export async function runConditionalPlanOnKernel(params: {
  bundle: BattleInputBundle;
  formation: Formation;
  partyEditor: PartyEditorConfig;
  plan: ConditionalBattlePlan;
  turnIndex?: number;
  environment?: Partial<BattleEnvironmentConfig>;
  initialHandOverride?: ObservedCard[];
  postSwapDeckMode?: HandTesterConfig['postSwapDeckMode'];
  /** Optional 5-card decks keyed by instanceId (e.g. 'slot-1'..'slot-6'); falls back to bundle servant cards. */
  servantDecks?: Record<string, readonly CardColor[]>;
  client?: LaplaceWorkerClient;
  signal?: AbortSignal;
}): Promise<ConditionalKernelRunResult> {
  const client = params.client ?? getLaplaceWorkerClient();
  const turnIdx = params.turnIndex ?? 0;
  const turnBlock = params.plan.turns[turnIdx];
  if (!turnBlock) {
    throw new Error('conditional_plan_missing_turn');
  }

  await client.initKernel(
    {
      constData: params.bundle.constData,
      mappingData: params.bundle.mappingData,
      classBoards: params.bundle.classBoards,
      grandGraphs: params.bundle.grandGraphs,
    },
    params.signal,
  );

  const created = await client.createSession(
    {
      bundle: params.bundle,
      formation: params.formation,
      environment: params.environment,
      seed: params.initialHandOverride
        ? { forcedHand: params.initialHandOverride }
        : undefined,
    },
    params.signal,
  );

  let snap = created.snapshot;
  const roster = buildFormationRoster(params.formation, params.partyEditor.slots);
  const observation = snapshotToBattleObservation({
    snapshot: snap,
    roster,
    overrideHand: params.initialHandOverride,
  });

  // FGO Order Change preserves the exact card count held by the swapped frontline slot this turn,
  // remapping those card slots onto the incoming servant's own 5-card deck.
  const resolveBundleDeck = (svtId: number | null): readonly CardColor[] | null => {
    if (svtId === null) return null;
    const rawServants = params.bundle.servants as Record<string, unknown> | undefined;
    const raw = rawServants?.[String(svtId)] as { cards?: unknown } | undefined;
    if (!raw || !Array.isArray(raw.cards)) return null;
    const nums = raw.cards.map((c) => {
      if (typeof c === 'number') return c;
      const s = String(c).toLowerCase();
      if (s === 'arts' || s === '1') return 1;
      if (s === 'buster' || s === '2') return 2;
      if (s === 'quick' || s === '3') return 3;
      return 0;
    });
    return nums.length >= 5 ? catalogCardsToDeck(nums) : null;
  };

  observation.onAfterOrderChange = ({ swappedOut, swappedIn }) => {
    if (!observation.cards) return;
    if (params.postSwapDeckMode === 'keep_colors') {
      const updated = observation.cards.map((c) =>
        c.ownerInstanceId === swappedOut.instanceId
          ? { ...c, ownerInstanceId: swappedIn.instanceId }
          : { ...c },
      );
      return {
        cards: updated,
        npUsable: { ...observation.npUsable, [swappedIn.instanceId]: true },
      };
    }
    const swappedInDeck =
      params.servantDecks?.[swappedIn.instanceId] ??
      (params.postSwapDeckMode === 'medusa_3q1a1b'
        ? (['quick', 'quick', 'quick', 'arts', 'buster'] as const)
        : resolveBundleDeck(swappedIn.svtId) ?? DEFAULT_FIVE_CARD_DECK);
    const updated = remapHandAfterOrderChange({
      cards: observation.cards,
      swappedOutInstanceId: swappedOut.instanceId,
      swappedInInstanceId: swappedIn.instanceId,
      swappedInDeck,
    });
    return {
      cards: updated,
      npUsable: { ...observation.npUsable, [swappedIn.instanceId]: true },
    };
  };

  // Evaluate conditional IR deterministically against current hand/roster/NP state
  const evaluation = evaluateConditionalTurn(params.plan, turnIdx, observation);

  // Translate evaluated IR steps into real headless kernel v2 steps!
  const executedKernelActions: BattleStepAction[] = [];
  const simRoster = buildFormationRoster(params.formation, params.partyEditor.slots);

  const resolveFrontSlotOfInstance = (instanceId?: string): number => {
    if (!instanceId) return 0;
    const idx = simRoster.frontline.findIndex((m) => m?.instanceId === instanceId);
    return idx >= 0 ? idx : 0;
  };

  for (const step of evaluation.executedSteps) {
    const d = step.detail ?? {};
    let action: BattleStepAction | null = null;

    if (step.type === 'orderChange') {
      const startSlot =
        typeof d.startingFrontSlot === 'number'
          ? d.startingFrontSlot
          : typeof d.starting === 'number'
            ? d.starting
            : 0;
      const subSlot =
        typeof d.subBackSlot === 'number'
          ? d.subBackSlot
          : typeof d.sub === 'number'
            ? d.sub
            : 0;
      action = { kind: 'orderChange', starting: startSlot, backup: subSlot };
      // Mirror swap in our local roster tracker so subsequent instance refs map accurately.
      const tmp = simRoster.frontline[startSlot];
      simRoster.frontline[startSlot] = simRoster.backline[subSlot];
      simRoster.backline[subSlot] = tmp;
    } else if (step.type === 'useSkill') {
      const actorSlot =
        typeof d.frontSlot === 'number'
          ? d.frontSlot
          : typeof d.actorFrontSlot === 'number'
            ? d.actorFrontSlot
            : resolveFrontSlotOfInstance(typeof d.actorInstanceId === 'string' ? d.actorInstanceId : undefined);
      const skillIndex = Math.max(0, Math.min(2, Number(d.skillSlot ?? 1) - 1));
      const targetSlot =
        typeof d.targetFrontSlot === 'number'
          ? d.targetFrontSlot
          : typeof d.targetInstanceId === 'string'
            ? resolveFrontSlotOfInstance(d.targetInstanceId)
            : undefined;
      action = {
        kind: 'skill',
        actor: actorSlot,
        skill: skillIndex,
        ...(targetSlot !== undefined ? { ally: targetSlot } : {}),
        ...(d.choice !== undefined && d.choice !== null ? { choice: String(d.choice) } : {}),
      };
    } else if (step.type === 'masterSkill') {
      const skillIndex = Math.max(0, Math.min(2, Number(d.skillSlot ?? 1) - 1));
      const targetSlot =
        typeof d.targetFrontSlot === 'number'
          ? d.targetFrontSlot
          : typeof d.targetInstanceId === 'string'
            ? resolveFrontSlotOfInstance(d.targetInstanceId)
            : undefined;
      action = {
        kind: 'masterSkill',
        skill: skillIndex,
        ...(targetSlot !== undefined ? { ally: targetSlot } : {}),
      };
    } else if (step.type === 'switchTarget') {
      const enemySlot = Math.max(0, Math.min(5, Number(d.enemySlot ?? 1) - 1));
      action = { kind: 'target', enemy: enemySlot };
    } else if (step.type === 'pickCards' && evaluation.pickedCards && evaluation.pickedCards.length > 0) {
      const attackCards = mapPickedCardsToKernelAttack(evaluation.pickedCards, snap, simRoster);
      action = { kind: 'attack', cards: attackCards };
    }

    if (action) {
      executedKernelActions.push(action);
      const stepRes = await client.step(created.sessionId, action, params.signal);
      snap = stepRes.snapshot;
    }
  }

  const lastAttack = findLastAttackRecorderEntry(snap);

  return {
    status: evaluation.status,
    pauseReason: evaluation.pauseReason,
    sessionId: created.sessionId,
    branchHits: evaluation.branchHits,
    executedKernelActions,
    pickedCards: evaluation.pickedCards ?? [],
    finalSnapshot: snap,
    lowDamage: lastAttack?.lowDamage ?? 0,
    avgDamage: lastAttack?.avgDamage ?? 0,
    highDamage: lastAttack?.highDamage ?? 0,
    overkillHits: lastAttack?.overkillHits ?? 0,
    npGain: lastAttack?.npGain ?? 0,
    starsGain: lastAttack?.starsGain ?? 0,
    allyNpAfter: snap.frontline
      .filter((a): a is NonNullable<typeof a> => a !== null)
      .map((a) => ({
        instanceId: a.instanceId,
        name: a.name,
        npPercent: Number((a.np / 100).toFixed(2)),
      })),
  };
}

export interface MedusaBranchKernelReport {
  scenarioId: string;
  label: string;
  result: ConditionalKernelRunResult;
}

/**
 * Runs all 4 Grand Saber Medusa acceptance scenarios (Branch 1 Nero >=2, Branch 2 Yamanami >=2,
 * Branch 3 Lan Ling >=2, plus Post-Swap All-Quick hand) through the real headless Laplace kernel.
 */
export async function runMedusaConditionalBranchesOnKernel(params: {
  bundle: BattleInputBundle;
  environment?: Partial<BattleEnvironmentConfig>;
  client?: LaplaceWorkerClient;
  signal?: AbortSignal;
}): Promise<MedusaBranchKernelReport[]> {
  const formation = buildMedusaSaberFormation();
  const partyEditor = buildMedusaSaberPartyEditorConfig();
  const plan = buildMedusaSaberConditionalPlan();

  const scenarios: Array<{
    id: string;
    label: string;
    hand: ObservedCard[];
    postSwapDeckMode: HandTesterConfig['postSwapDeckMode'];
  }> = [
    {
      id: 'branch-1-nero-2nq',
      label: '① 尼禄≥2张 (换人后 2 非绿 + 宝具)',
      hand: createMedusaPresetHand('nero', 2),
      postSwapDeckMode: 'keep_colors',
    },
    {
      id: 'branch-2-yamanami-1nq',
      label: '② 山南≥2张 (换人后 1 非绿 + 绿 + 宝具)',
      hand: createMedusaPresetHand('yamanami', 1),
      postSwapDeckMode: 'keep_colors',
    },
    {
      id: 'branch-3-lanling-0nq',
      label: '③ 兰陵王≥2张 (换人后全绿 0 非绿 -> 绿/绿/宝具)',
      hand: createMedusaPresetHand('lanling', 0),
      postSwapDeckMode: 'keep_colors',
    },
    {
      id: 'branch-1-post-swap-all-quick',
      label: '④ 换人后美杜莎全绿手牌 (0 非绿 -> 绿/绿/宝具)',
      hand: createMedusaPresetHand('nero', 0),
      postSwapDeckMode: 'keep_colors',
    },
  ];

  const reports: MedusaBranchKernelReport[] = [];
  for (const sc of scenarios) {
    const result = await runConditionalPlanOnKernel({
      bundle: params.bundle,
      formation,
      partyEditor,
      plan,
      turnIndex: 0,
      environment: params.environment,
      initialHandOverride: sc.hand,
      postSwapDeckMode: sc.postSwapDeckMode,
      client: params.client,
      signal: params.signal,
    });
    reports.push({ scenarioId: sc.id, label: sc.label, result });
  }
  return reports;
}

function mapPickedCardsToKernelAttack(
  picks: PickedCardChoice[],
  snap: BattleSnapshot,
  roster: RosterSnapshot,
): Array<{ actor: number; card: number | 'np'; critical: boolean }> {
  const usedFaceKeys = new Set<string>();
  const availableFaces = (snap.cards ?? []).filter((c) => c.cardIndex !== 'np' && c.available);

  return picks.slice(0, 3).map((pick, idx) => {
    if (pick.kind === 'np') {
      return { actor: pick.frontSlot, card: 'np', critical: false };
    }
    if (pick.kind === 'face') {
      const ownerFront = roster.frontline.findIndex(
        (m) => m?.instanceId === pick.card.ownerInstanceId,
      );
      const wantType = colorToCardType(pick.card.color);
      const match = availableFaces.find(
        (c) =>
          !usedFaceKeys.has(`${c.actor}:${c.cardIndex}`) &&
          (ownerFront < 0 || c.actor === ownerFront) &&
          (wantType === 0 || c.cardType === wantType),
      );
      if (match) {
        usedFaceKeys.add(`${match.actor}:${match.cardIndex}`);
        return { actor: match.actor, card: match.cardIndex as number, critical: false };
      }
      const actor = ownerFront >= 0 ? ownerFront : 0;
      const cardIdx = pick.position % 5;
      usedFaceKeys.add(`${actor}:${cardIdx}`);
      return { actor, card: cardIdx, critical: false };
    }
    const fallback = availableFaces.find((c) => !usedFaceKeys.has(`${c.actor}:${c.cardIndex}`));
    if (fallback) {
      usedFaceKeys.add(`${fallback.actor}:${fallback.cardIndex}`);
      return { actor: fallback.actor, card: fallback.cardIndex as number, critical: false };
    }
    return { actor: idx % 3, card: idx % 5, critical: false };
  });
}

export function convertLegacyStepActionToV2(action: Record<string, unknown>): BattleStepAction {
  const type = String(action.type ?? '');
  if (type === 'target') {
    return {
      kind: 'target',
      ...(typeof action.enemy === 'number' ? { enemy: action.enemy } : {}),
      ...(typeof action.ally === 'number' ? { ally: action.ally } : {}),
    };
  }
  if (type === 'orderChange') {
    return {
      kind: 'orderChange',
      starting: Number(action.starting ?? 0),
      backup: Number(action.backup ?? 0),
    };
  }
  if (type === 'commandSpell') {
    return {
      kind: 'commandSpell',
      effect: (action.effect as 'np' | 'hp' | 'revive') ?? 'np',
      ally: Number(action.ally ?? 0),
    };
  }
  if (type === 'skill') {
    if (action.actor === null || action.actor === undefined) {
      return {
        kind: 'masterSkill',
        skill: Number(action.skill ?? 0),
        ...(typeof action.ally === 'number' ? { ally: action.ally } : {}),
      };
    }
    return {
      kind: 'skill',
      actor: Number(action.actor),
      skill: Number(action.skill ?? 0),
      ...(typeof action.ally === 'number' ? { ally: action.ally } : {}),
      ...(Array.isArray(action.targets) ? { targets: action.targets as number[] } : {}),
    };
  }
  if (type === 'attack') {
    const cards = Array.isArray(action.cards)
      ? (action.cards as Array<{ actor: number; card: number | 'np'; critical: boolean }>)
      : [];
    return { kind: 'attack', cards };
  }
  return { kind: 'setEnv' };
}

function findLastAttackRecorderEntry(snap: BattleSnapshot) {
  for (let g = (snap.recorder?.length ?? 0) - 1; g >= 0; g--) {
    const entries = snap.recorder[g]?.entries ?? [];
    for (let e = entries.length - 1; e >= 0; e--) {
      if (entries[e].kind === 'attack' || entries[e].lowDamage !== undefined) {
        return entries[e];
      }
    }
  }
  return null;
}

function extractWaveSummaries(snap: BattleSnapshot): LinearDriverResult['waveSummaries'] {
  const summaries: LinearDriverResult['waveSummaries'] = [];
  for (const group of snap.recorder ?? []) {
    for (const entry of group.entries) {
      if (entry.kind === 'attack' || entry.lowDamage !== undefined) {
        summaries.push({
          wave: group.wave,
          turn: group.turn,
          lowDamage: entry.lowDamage ?? 0,
          avgDamage: entry.avgDamage ?? 0,
          highDamage: entry.highDamage ?? 0,
          npGain: entry.npGain ?? 0,
          starsGain: entry.starsGain ?? 0,
        });
      }
    }
  }
  return summaries;
}
