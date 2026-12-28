import { buildFormationRoster, type RosterSnapshot } from '../actionRoster';
import {
  evaluateConditionalTurn,
  type BattleObservationSnapshot,
  type CardColor,
  type ConditionalBattlePlan,
  type ConditionalInstruction,
  type ConditionalTurnBlock,
  type PickedCardChoice,
} from '../conditionalBattle';
import {
  computeNpDeficitWithFgoRounding,
  createInitialDeckState,
  estimateCardCritRates,
  isCritGuaranteed,
  isNpReadyWithFgoRounding,
} from '../handProbability';
import { convertLegacyStepActionToV2 } from '../laplace/battleIrDriver';
import {
  getLaplaceWorkerClient,
  type LaplaceWorkerClient,
  type LaplaceWorkerPool,
} from '../laplace/laplaceWorkerClient';
import type { BattleSnapshot, BattleStepAction } from '../laplace/types';
import { nextSimulationStep, simulationPlan, type SimulationCard } from '../simulationPlan';
import type { LongTaskCenter } from '../ai/longTaskCenter';
import {
  evaluatePlanCapabilityStatus,
  isCapabilityTierAllowed,
  RUNTIME_CAPABILITY_MANIFEST,
} from './capabilities';
import { computeFingerprintFromPlanInput } from './reportStore';
import {
  cardSlotSnapshotsToObservedCards,
  createSeededRng,
  generateStressScenarios,
  remapCardSlotHandAfterOrderChange,
  resolveServantDecksForFormation,
  shuffleCardSlotHand,
} from './sampler';
import type {
  CardSlotSnapshot,
  PlanCapabilityStatus,
  StressBranchStat,
  StressFailureCategory,
  StressFailureCluster,
  StressFailureDeficit,
  StressInputFingerprint,
  StressMinimalSeed,
  StressPlanInput,
  StressProgressUpdate,
  StressReferenceRollSummary,
  StressReport,
  StressScenario,
  StressTestConfig,
  StressTurnDistributionEntry,
  StressWavePassRate,
} from './types';

// ============================================================================
// Checkpoint & Lifecycle Types
// ============================================================================

interface SerializedClusterAccumulator {
  clusterId: string;
  wave: number;
  turn: number;
  category: StressFailureCategory;
  probabilityWeight: number;
  sampleCount: number;
  worstDeficit: StressFailureDeficit;
  minimalSeed: StressMinimalSeed;
  suggestedRemedyHint: string;
  branchPath?: string;
}

interface SerializedWaveStat {
  wave: number;
  simPassWeight: number;
  execSafePassWeight: number;
  totalWeight: number;
  evaluatedCount: number;
}

interface SerializedTurnStat {
  turns: number;
  count: number;
  weight: number;
}

interface SerializedBranchStat {
  branchNodeId: string;
  branchId: string;
  count: number;
  weight: number;
}

export interface StressRunCheckpointState {
  version: 1;
  inputFingerprint: string;
  completedCount: number;
  totalScenarios: number;
  totalWeight: number;
  simPassWeight: number;
  execSafePassWeight: number;
  turnsWeightedSum: number;
  worstTurns: number;
  uniqueKernelExecutions: number;
  waveStats: Record<string, SerializedWaveStat>;
  turnHistogram: Record<string, SerializedTurnStat>;
  branchCounts: Record<string, SerializedBranchStat>;
  clusters: Record<string, SerializedClusterAccumulator>;
}

export class StressRunPausedError extends Error {
  readonly checkpoint: StressRunCheckpointState;
  readonly longTaskId?: string;

  constructor(checkpoint: StressRunCheckpointState, longTaskId?: string) {
    super('STRESS_RUN_PAUSED');
    this.name = 'StressRunPausedError';
    this.checkpoint = checkpoint;
    this.longTaskId = longTaskId;
  }
}

export interface StressRunOptions {
  input: StressPlanInput;
  config: StressTestConfig;
  /** Optional explicit scenarios override (otherwise generated deterministically from `config`). */
  scenarios?: StressScenario[];
  client?: LaplaceWorkerClient;
  pool?: LaplaceWorkerPool;
  longTaskCenter?: LongTaskCenter;
  /** Existing LongTaskCenter taskId to resume from checkpoint. */
  longTaskId?: string;
  /** Direct checkpoint to resume from (works even without LongTaskCenter). */
  resumeCheckpoint?: StressRunCheckpointState;
  /** Optional test/caller hook to pause cleanly after completing chunk index N (0-based). */
  stopAfterChunkIndex?: number;
  signal?: AbortSignal;
  onProgress?: (update: StressProgressUpdate) => void;
  onChunkComplete?: (
    chunkIndex: number,
    checkpoint: StressRunCheckpointState,
  ) => void | Promise<void>;
}

export type StressRunOutcome =
  | { status: 'completed'; report: StressReport; longTaskId?: string }
  | { status: 'paused'; checkpoint: StressRunCheckpointState; longTaskId?: string }
  | { status: 'cancelled'; checkpoint: StressRunCheckpointState; longTaskId?: string };

// ============================================================================
// Internal Kernel Execution Cache & Scenario Evaluation
// ============================================================================

interface CachedKernelOutcome {
  snapshot: BattleSnapshot | null;
  failed: boolean;
  errorCode?: string;
}

interface SingleScenarioOutcome {
  simPassed: boolean;
  execSafePassed: boolean;
  turnsUsed: number;
  wavePassed: Array<{ wave: number; simPassed: boolean; execSafePassed: boolean }>;
  branchHits: Record<string, string>;
  failure?: {
    wave: number;
    turn: number;
    category: StressFailureCategory;
    deficit: StressFailureDeficit;
    branchPath?: string;
    deficitSummary: string;
  };
}

function colorToCardType(color: CardColor): number {
  if (color === 'arts') return 1;
  if (color === 'buster') return 2;
  if (color === 'quick') return 3;
  return 0;
}

function buildRemedyHint(category: StressFailureCategory, wave: number, deficit: StressFailureDeficit): string {
  switch (category) {
    case 'damage_shortfall':
      return `W${wave} 伤害差 ${Math.round(deficit.value).toLocaleString()} HP：可尝试补开闲置加攻/降防技能、御主加攻，或锁定输出高倍率红卡补刀`;
    case 'np_shortfall':
      return `W${wave} NP 差 ${deficit.value.toFixed(1)}%：可尝试按需补开闲置充能技能，或调整连携优先输出蓝卡`;
    case 'card_condition_miss':
      return `W${wave} 未抽到必需手牌组合（缺 ${deficit.value} 张）：可尝试配置御主洗牌兜底，或放宽出卡规则/增加补刀分支`;
    case 'branch_unknown':
      return `W${wave} 命中未知/不可观测分支：请补充兜底动作或改用 P0 可观测条件`;
    case 'over_turn_limit':
      return `W${wave} 超过目标回合上限（超出 ${deficit.value} 回合）：请提升低乱数清波伤害或启用高伤补刀路线`;
  }
}

function sumAliveEnemyHp(snap: BattleSnapshot): number {
  let total = 0;
  for (const enemy of snap.enemies ?? []) {
    if (!enemy) continue;
    if (enemy.alive === false) continue;
    if (enemy.hp > 0) total += enemy.hp;
  }
  return total;
}

function countVisibleEnemies(snap: BattleSnapshot): number {
  return (snap.enemies ?? []).filter((e) => e !== null && e.alive !== false && e.hp > 0).length;
}

function resolveCritFlagsForHand(params: {
  hand: readonly CardSlotSnapshot[];
  stars: number;
  critPolicy: StressTestConfig['critPolicy'];
  rng: () => number;
}): boolean[] {
  const { hand, stars, critPolicy, rng } = params;
  if (isCritGuaranteed(stars)) {
    return hand.map(() => true);
  }
  if (critPolicy === 'guaranteed_only') {
    return hand.map((c) => typeof c.critRate === 'number' && c.critRate >= 100);
  }
  // 'star_weighted': compute per-card crit probability using handProbability.estimateCardCritRates
  const explicitRates = hand.every((c) => typeof c.critRate === 'number');
  if (explicitRates) {
    return hand.map((c) => rng() * 100 < (c.critRate ?? 0));
  }
  const probs = estimateCardCritRates({
    effectiveServantWeights: hand.map(() => 100),
    starsAvailable: Math.max(0, stars),
  });
  return probs.map((p) => rng() < p);
}

function buildAttackCardsFromPicks(params: {
  picks: readonly PickedCardChoice[];
  hand: readonly CardSlotSnapshot[];
  snap: BattleSnapshot;
  roster: RosterSnapshot;
  critFlags: readonly boolean[];
}): Array<{ actor: number; card: number | 'np'; critical: boolean }> {
  const { picks, hand, snap, roster, critFlags } = params;
  const usedFaceKeys = new Set<string>();
  const availableFaces = (snap.cards ?? []).filter((c) => c.cardIndex !== 'np' && c.available);

  return picks.slice(0, 3).map((pick, idx) => {
    if (pick.kind === 'np') {
      return { actor: pick.frontSlot, card: 'np', critical: false };
    }
    if (pick.kind === 'face') {
      const slotCard = hand[pick.position];
      const ownerFront = roster.frontline.findIndex(
        (m) => m?.instanceId === (pick.card.ownerInstanceId ?? slotCard?.ownerInstanceId),
      );
      const actor = ownerFront >= 0 ? ownerFront : (slotCard?.servantSlot ?? 0);
      const crit = critFlags[pick.position] ?? false;

      if (slotCard && !usedFaceKeys.has(`${actor}:${slotCard.cardIndex}`)) {
        usedFaceKeys.add(`${actor}:${slotCard.cardIndex}`);
        return { actor, card: slotCard.cardIndex, critical: crit };
      }

      const wantType = colorToCardType(pick.card.color);
      const match = availableFaces.find(
        (c) =>
          !usedFaceKeys.has(`${c.actor}:${c.cardIndex}`) &&
          c.actor === actor &&
          (wantType === 0 || c.cardType === wantType),
      );
      if (match) {
        usedFaceKeys.add(`${match.actor}:${match.cardIndex}`);
        return { actor: match.actor, card: match.cardIndex as number, critical: crit };
      }
      const cardIdx = pick.position % 5;
      usedFaceKeys.add(`${actor}:${cardIdx}`);
      return { actor, card: cardIdx, critical: crit };
    }

    // 'auto': pick first unused card from the dealt hand
    for (let h = 0; h < hand.length; h++) {
      const slotCard = hand[h];
      const ownerFront = roster.frontline.findIndex(
        (m) => m?.instanceId === slotCard.ownerInstanceId,
      );
      const actor = ownerFront >= 0 ? ownerFront : slotCard.servantSlot;
      const key = `${actor}:${slotCard.cardIndex}`;
      if (!slotCard.immobilized && !usedFaceKeys.has(key)) {
        usedFaceKeys.add(key);
        return { actor, card: slotCard.cardIndex, critical: critFlags[h] ?? false };
      }
    }
    const fallback = availableFaces.find((c) => !usedFaceKeys.has(`${c.actor}:${c.cardIndex}`));
    if (fallback) {
      usedFaceKeys.add(`${fallback.actor}:${fallback.cardIndex}`);
      return { actor: fallback.actor, card: fallback.cardIndex as number, critical: false };
    }
    return { actor: idx % 3, card: idx % 5, critical: false };
  });
}

function buildKernelActionsFromExecutedSteps(params: {
  steps: ReturnType<typeof evaluateConditionalTurn>['executedSteps'];
  pickedCards: PickedCardChoice[] | null;
  hand: readonly CardSlotSnapshot[];
  snap: BattleSnapshot;
  simRoster: RosterSnapshot;
  critFlags: readonly boolean[];
}): BattleStepAction[] {
  const { steps, pickedCards, hand, snap, simRoster, critFlags } = params;
  const actions: BattleStepAction[] = [];

  const resolveFrontSlot = (instanceId?: string, oneBasedSlot?: number): number => {
    if (instanceId) {
      const found = simRoster.frontline.findIndex((m) => m?.instanceId === instanceId);
      if (found >= 0) return found;
    }
    if (typeof oneBasedSlot === 'number' && oneBasedSlot >= 1 && oneBasedSlot <= 3) {
      return oneBasedSlot - 1;
    }
    return 0;
  };

  const resolveBackSlot = (instanceId?: string, oneBasedSlot?: number): number => {
    if (instanceId) {
      const found = simRoster.backline.findIndex((m) => m?.instanceId === instanceId);
      if (found >= 0) return found;
    }
    if (typeof oneBasedSlot === 'number' && oneBasedSlot >= 1 && oneBasedSlot <= 3) {
      return oneBasedSlot - 1;
    }
    return 0;
  };

  for (const step of steps) {
    const d = step.detail ?? {};
    if (step.type === 'orderChange') {
      const starting = resolveFrontSlot(
        typeof d.swappedOut === 'string' ? d.swappedOut : undefined,
        typeof d.startingFrontSlot === 'number' ? d.startingFrontSlot : undefined,
      );
      const backup = resolveBackSlot(
        typeof d.swappedIn === 'string' ? d.swappedIn : undefined,
        typeof d.subBackSlot === 'number' ? d.subBackSlot : undefined,
      );
      actions.push({ kind: 'orderChange', starting, backup });
      const tmp = simRoster.frontline[starting];
      simRoster.frontline[starting] = simRoster.backline[backup];
      simRoster.backline[backup] = tmp;
    } else if (step.type === 'useSkill') {
      const actor = resolveFrontSlot(
        typeof d.actorInstanceId === 'string' ? d.actorInstanceId : undefined,
        typeof d.frontSlot === 'number' ? d.frontSlot : undefined,
      );
      const skill = Math.max(0, Math.min(2, Number(d.skillSlot ?? 1) - 1));
      const ally =
        typeof d.targetInstanceId === 'string' && d.targetInstanceId
          ? resolveFrontSlot(d.targetInstanceId)
          : undefined;
      actions.push({
        kind: 'skill',
        actor,
        skill,
        ...(ally !== undefined ? { ally } : {}),
        ...(d.choice !== undefined && d.choice !== null ? { choice: String(d.choice) } : {}),
      });
    } else if (step.type === 'masterSkill') {
      const skill = Math.max(0, Math.min(2, Number(d.skillSlot ?? 1) - 1));
      const ally =
        typeof d.targetInstanceId === 'string' && d.targetInstanceId
          ? resolveFrontSlot(d.targetInstanceId)
          : undefined;
      actions.push({
        kind: 'masterSkill',
        skill,
        ...(ally !== undefined ? { ally } : {}),
      });
    } else if (step.type === 'switchTarget') {
      const enemy = Math.max(0, Math.min(5, Number(d.enemySlot ?? 1) - 1));
      actions.push({ kind: 'target', enemy });
    } else if (step.type === 'pickCards' && pickedCards && pickedCards.length > 0) {
      const cards = buildAttackCardsFromPicks({
        picks: pickedCards,
        hand,
        snap,
        roster: simRoster,
        critFlags,
      });
      actions.push({ kind: 'attack', cards });
    }
  }
  return actions;
}

function findTurnBlockIndex(
  plan: ConditionalBattlePlan,
  wave: number,
  turn: number,
  fallbackIndex: number,
): number {
  const exact = plan.turns.findIndex((t) => t.wave === wave && t.turn === turn);
  if (exact >= 0) return exact;
  if (fallbackIndex >= 0 && fallbackIndex < plan.turns.length) return fallbackIndex;
  return -1;
}

/**
 * Checks if a turn block has leading deterministic skill/swap actions before a branch/pickCards
 * so the runner can step those actions on the kernel first and feed updated NP/CDs to the branch.
 */
function splitLeadingDeterministicActions(
  turn: ConditionalTurnBlock,
): { leading: ConditionalInstruction[]; remainder: ConditionalInstruction[] } {
  const leading: ConditionalInstruction[] = [];
  let splitIdx = 0;
  for (let i = 0; i < turn.actions.length; i++) {
    const inst = turn.actions[i];
    if (
      inst.type === 'useSkill' ||
      inst.type === 'masterSkill' ||
      inst.type === 'orderChange' ||
      inst.type === 'switchTarget'
    ) {
      leading.push(inst);
      splitIdx = i + 1;
    } else {
      break;
    }
  }
  // Only split if there IS a branch/pickCards/shuffle/etc. following the leading actions
  if (leading.length === 0 || splitIdx >= turn.actions.length) {
    return { leading: [], remainder: turn.actions };
  }
  return { leading, remainder: turn.actions.slice(splitIdx) };
}

// ============================================================================
// BatchStressRunner
// ============================================================================

export class BatchStressRunner {
  private readonly kernelCache = new Map<string, CachedKernelOutcome>();
  private uniqueKernelExecutions = 0;
  private initializedClient: LaplaceWorkerClient | null = null;

  clearCache(): void {
    this.kernelCache.clear();
    this.uniqueKernelExecutions = 0;
  }

  private async ensureKernelReady(
    client: LaplaceWorkerClient,
    input: StressPlanInput,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!input.bundle) return;
    if (this.initializedClient === client) return;
    await client.initKernel(
      {
        constData: input.bundle.constData,
        mappingData: input.bundle.mappingData,
        classBoards: input.bundle.classBoards,
        grandGraphs: input.bundle.grandGraphs,
      },
      signal,
    );
    this.initializedClient = client;
  }

  private async executeKernelPrefix(params: {
    client: LaplaceWorkerClient;
    input: StressPlanInput;
    rngKey: string;
    initialRoll: number;
    waveRandoms?: Record<number, number>;
    actions: readonly BattleStepAction[];
    signal?: AbortSignal;
  }): Promise<CachedKernelOutcome> {
    const { client, input, rngKey, initialRoll, waveRandoms, actions, signal } = params;
    const cacheKey = `${rngKey}::${JSON.stringify(actions)}`;
    const cached = this.kernelCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    if (!input.bundle) {
      return { snapshot: null, failed: true, errorCode: 'missing_battle_bundle' };
    }

    this.uniqueKernelExecutions += 1;
    let sessionId: string | null = null;
    try {
      const created = await client.createSession(
        {
          bundle: input.bundle,
          formation: input.formation,
          environment: { random: initialRoll },
        },
        signal,
      );
      sessionId = created.sessionId;
      let snap = created.snapshot;
      let currentRoll = initialRoll;

      for (const action of actions) {
        if (signal?.aborted) {
          throw new DOMException('Cancelled', 'AbortError');
        }
        if (snap.finished || snap.failed) break;
        if (waveRandoms && typeof waveRandoms[snap.wave] === 'number' && waveRandoms[snap.wave] !== currentRoll) {
          currentRoll = waveRandoms[snap.wave];
          const envRes = await client.step(
            sessionId,
            { kind: 'setEnv', random: currentRoll },
            signal,
          );
          snap = envRes.snapshot;
        }
        const stepRes = await client.step(sessionId, action, signal);
        snap = stepRes.snapshot;
      }

      const outcome: CachedKernelOutcome = {
        snapshot: snap,
        failed: snap.failed,
      };
      this.kernelCache.set(cacheKey, outcome);
      return outcome;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const code =
        (err as { code?: string })?.code ??
        (err instanceof Error ? err.message : String(err));
      const outcome: CachedKernelOutcome = {
        snapshot: null,
        failed: true,
        errorCode: code,
      };
      this.kernelCache.set(cacheKey, outcome);
      return outcome;
    } finally {
      if (sessionId) {
        void client.disposeSession(sessionId).catch(() => {});
      }
    }
  }

  private async evaluateScenarioWithKernel(params: {
    scenario: StressScenario;
    input: StressPlanInput;
    config: StressTestConfig;
    client: LaplaceWorkerClient;
    initialRoster: RosterSnapshot;
    servantDecks: Record<string, readonly CardColor[]>;
    planExecSafe: boolean;
    signal?: AbortSignal;
  }): Promise<SingleScenarioOutcome> {
    const {
      scenario,
      input,
      config,
      client,
      initialRoster,
      servantDecks,
      planExecSafe,
      signal,
    } = params;

    const initialRoll = scenario.waveRandoms?.[1] ?? scenario.randomRoll ?? 900;
    const rngKey = scenario.waveRandoms
      ? `wave:${Object.entries(scenario.waveRandoms)
          .sort(([a], [b]) => Number(a) - Number(b))
          .map(([w, r]) => `${w}=${r}`)
          .join(',')}`
      : `roll:${initialRoll}`;

    const initialRes = await this.executeKernelPrefix({
      client,
      input,
      rngKey,
      initialRoll,
      waveRandoms: scenario.waveRandoms,
      actions: [],
      signal,
    });
    if (!initialRes.snapshot) {
      return {
        simPassed: false,
        execSafePassed: false,
        turnsUsed: 1,
        wavePassed: [{ wave: 1, simPassed: false, execSafePassed: false }],
        branchHits: {},
        failure: {
          wave: 1,
          turn: 1,
          category: 'branch_unknown',
          deficit: { metric: 'cards', value: 1 },
          deficitSummary: initialRes.errorCode ?? 'kernel_init_failed',
        },
      };
    }

    let snap = initialRes.snapshot;
    const executedActions: BattleStepAction[] = [];
    const wavePassedMap = new Map<number, { simPassed: boolean; execSafePassed: boolean }>();
    const branchHits: Record<string, string> = {};
    const critRng = createSeededRng(`${scenario.seedHash}:crit`);
    const shuffleRng = createSeededRng(`${scenario.seedHash}:shuffle`);

    const roster: RosterSnapshot = {
      frontline: initialRoster.frontline.map((m) => (m ? { ...m } : null)),
      backline: initialRoster.backline.map((m) => (m ? { ...m } : null)),
      retreated: initialRoster.retreated.map((m) => ({ ...m })),
    };

    const conditionalPlan = input.conditionalPlan ?? null;
    const linearSteps = !conditionalPlan && input.skillCommand?.trim()
      ? simulationPlan(input.skillCommand)
      : null;

    const maxTurns = Math.max(
      config.maxTurns ?? 0,
      config.targetTurnLimit ?? 0,
      conditionalPlan?.maxTotalTurns ?? 0,
      conditionalPlan?.turns.length ?? 0,
      snap.totalWaves ?? 3,
      3,
    );

    let turnsUsed = 0;
    let linearIndex = 0;

    // ------------------------------------------------------------------
    // Mode A1: Conditional Battle Plan on Real Laplace Kernel
    // ------------------------------------------------------------------
    if (conditionalPlan && conditionalPlan.turns.length > 0) {
      let prevWave = snap.wave;
      let waveTurn = 1;
      let orderChanged = false;
      const executionLog: BattleObservationSnapshot['executionLog'] = {
        executedGroups: {},
        lastBranchHit: {},
        confirmedSkills: {},
        followUpCount: 0,
        shuffleCountBattle: 0,
        shuffleCountWave: 0,
      };

      for (let turnOffset = 0; turnOffset < maxTurns; turnOffset++) {
        if (snap.finished || snap.failed) break;
        const turnBlockIdx = findTurnBlockIndex(
          conditionalPlan,
          snap.wave,
          snap.turn,
          turnOffset,
        );
        if (turnBlockIdx < 0) break;

        const waveBefore = snap.wave;
        const turnBefore = snap.turn;
        turnsUsed = turnBefore;
        const turnBlock = conditionalPlan.turns[turnBlockIdx];
        let activeHand: CardSlotSnapshot[] = (
          scenario.handsByTurn[turnOffset] ??
          scenario.handsByTurn[scenario.handsByTurn.length - 1] ??
          []
        ).map((c) => ({ ...c }));

        // If turn has leading deterministic skills before a branch/pickCards, execute them
        // on the memoized kernel prefix first so the branch observes real post-skill NP/CDs!
        const { leading, remainder } = splitLeadingDeterministicActions(turnBlock);
        let evalPlan = conditionalPlan;
        let evalTurnIdx = turnBlockIdx;

        if (leading.length > 0) {
          const leadPlan: ConditionalBattlePlan = {
            ...conditionalPlan,
            turns: [{ ...turnBlock, actions: leading, merges: [] }],
          };
          const leadObs = this.buildObservationFromSnapshot({
            snap,
            roster,
            hand: activeHand,
            waveTurn,
            justChangedWave: turnOffset === 0 || snap.wave !== prevWave,
            orderChanged,
            executionLog,
            npUsableOverride: input.npUsableOverride,
            starsOverride: config.starsByTurn?.[turnBefore],
            servantDecks,
            shuffleRng,
            onHandUpdated: (nextHand) => {
              activeHand = nextHand;
            },
          });
          const leadEval = evaluateConditionalTurn(leadPlan, 0, leadObs);
          if (leadEval.status !== 'completed') {
            return this.buildConditionalEvalFailure({
              wave: waveBefore,
              turn: turnBefore,
              evaluation: leadEval,
              branchHits,
              wavePassedMap,
              turnsUsed,
            });
          }
          const leadCritFlags = resolveCritFlagsForHand({
            hand: activeHand,
            stars: config.starsByTurn?.[turnBefore] ?? snap.stars,
            critPolicy: config.critPolicy,
            rng: critRng,
          });
          const leadActions = buildKernelActionsFromExecutedSteps({
            steps: leadEval.executedSteps,
            pickedCards: null,
            hand: activeHand,
            snap,
            simRoster: roster,
            critFlags: leadCritFlags,
          });
          if (leadEval.executedSteps.some((s) => s.type === 'orderChange')) {
            orderChanged = true;
          }
          executedActions.push(...leadActions);
          const leadRes = await this.executeKernelPrefix({
            client,
            input,
            rngKey,
            initialRoll,
            waveRandoms: scenario.waveRandoms,
            actions: executedActions,
            signal,
          });
          if (!leadRes.snapshot || leadRes.failed) {
            return this.buildKernelStepFailure({
              wave: waveBefore,
              turn: turnBefore,
              snap: leadRes.snapshot ?? snap,
              errorCode: leadRes.errorCode,
              branchHits,
              wavePassedMap,
              turnsUsed,
            });
          }
          snap = leadRes.snapshot;
          evalPlan = {
            ...conditionalPlan,
            turns: [{ ...turnBlock, actions: remainder }],
          };
          evalTurnIdx = 0;
        }

        const obs = this.buildObservationFromSnapshot({
          snap,
          roster,
          hand: activeHand,
          waveTurn,
          justChangedWave: turnOffset === 0 || snap.wave !== prevWave,
          orderChanged,
          executionLog,
          npUsableOverride: input.npUsableOverride,
          starsOverride: config.starsByTurn?.[turnBefore],
          servantDecks,
          shuffleRng,
          onHandUpdated: (nextHand) => {
            activeHand = nextHand;
          },
        });

        const evaluation = evaluateConditionalTurn(evalPlan, evalTurnIdx, obs);
        Object.assign(branchHits, evaluation.branchHits);

        if (evaluation.status !== 'completed') {
          return this.buildConditionalEvalFailure({
            wave: waveBefore,
            turn: turnBefore,
            evaluation,
            branchHits,
            wavePassedMap,
            turnsUsed,
          });
        }

        if (evaluation.executedSteps.some((s) => s.type === 'orderChange')) {
          orderChanged = true;
        }
        const critFlags = resolveCritFlagsForHand({
          hand: activeHand,
          stars: config.starsByTurn?.[turnBefore] ?? snap.stars,
          critPolicy: config.critPolicy,
          rng: critRng,
        });
        const turnActions = buildKernelActionsFromExecutedSteps({
          steps: evaluation.executedSteps,
          pickedCards: evaluation.pickedCards,
          hand: activeHand,
          snap,
          simRoster: roster,
          critFlags,
        });

        // Verify requested NPs are actually ready (or let kernel validate after skills)
        executedActions.push(...turnActions);
        const stepRes = await this.executeKernelPrefix({
          client,
          input,
          rngKey,
          initialRoll,
          waveRandoms: scenario.waveRandoms,
          actions: executedActions,
          signal,
        });

        if (!stepRes.snapshot || stepRes.failed) {
          return this.buildKernelStepFailure({
            wave: waveBefore,
            turn: turnBefore,
            snap: stepRes.snapshot ?? snap,
            errorCode: stepRes.errorCode,
            branchHits,
            wavePassedMap,
            turnsUsed,
          });
        }

        snap = stepRes.snapshot;
        const clearedWave = snap.won || snap.wave > waveBefore;
        wavePassedMap.set(waveBefore, {
          simPassed: clearedWave,
          execSafePassed: clearedWave && planExecSafe,
        });

        if (snap.wave !== prevWave) {
          prevWave = snap.wave;
          waveTurn = 1;
          executionLog.shuffleCountWave = 0;
        } else {
          waveTurn += 1;
        }

        if (snap.won) break;
      }
    } else if (linearSteps && linearSteps.length > 0) {
      // ------------------------------------------------------------------
      // Mode A2: Linear FGA Plan on Real Laplace Kernel
      // ------------------------------------------------------------------
      let linearWave = snap.wave;
      let linearWaveTurn = 1;
      while (linearIndex < linearSteps.length && !snap.finished && !snap.failed) {
        const waveBefore = snap.wave;
        const turnBefore = snap.turn;
        turnsUsed = turnBefore;
        const turnOffset = Math.max(0, turnBefore - 1);
        const hand =
          scenario.handsByTurn[turnOffset] ??
          scenario.handsByTurn[scenario.handsByTurn.length - 1] ??
          [];
        const critFlags = resolveCritFlagsForHand({
          hand,
          stars: config.starsByTurn?.[turnBefore] ?? snap.stars,
          critPolicy: config.critPolicy,
          rng: critRng,
        });

        let decision = nextSimulationStep(linearSteps, linearIndex, {
          wave: snap.wave,
          turn: linearWaveTurn,
          finished: snap.finished,
          failed: snap.failed,
        });

        if (decision.kind === 'cards') {
          const picked: SimulationCard[] = [];
          const used = new Set<string>();
          for (let h = 0; h < hand.length && picked.length < decision.count; h++) {
            const c = hand[h];
            if (c.immobilized) continue;
            const key = `${c.servantSlot}:${c.cardIndex}`;
            if (used.has(key)) continue;
            used.add(key);
            picked.push({
              actor: c.servantSlot,
              card: c.cardIndex,
              critical: critFlags[h] ?? false,
            });
          }
          // Fallback to available snapshot cards if hand had fewer usable cards
          for (const sc of snap.cards ?? []) {
            if (picked.length >= decision.count) break;
            if (sc.cardIndex === 'np' || !sc.available) continue;
            const key = `${sc.actor}:${sc.cardIndex}`;
            if (used.has(key)) continue;
            used.add(key);
            picked.push({
              actor: sc.actor,
              card: sc.cardIndex as number,
              critical: false,
            });
          }
          decision = nextSimulationStep(
            linearSteps,
            linearIndex,
            { wave: snap.wave, turn: linearWaveTurn, finished: snap.finished, failed: snap.failed },
            picked,
          );
        }

        if (decision.kind === 'complete') break;
        if (decision.kind === 'error') {
          if (decision.code === 'plan_position_mismatch') {
            // Did not advance wave as expected -> damage shortfall on current wave!
            const remHp = sumAliveEnemyHp(snap);
            wavePassedMap.set(waveBefore, { simPassed: false, execSafePassed: false });
            return {
              simPassed: false,
              execSafePassed: false,
              turnsUsed,
              wavePassed: toWavePassedArray(wavePassedMap),
              branchHits,
              failure: {
                wave: waveBefore,
                turn: turnBefore,
                category: remHp > 0 ? 'damage_shortfall' : 'over_turn_limit',
                deficit: remHp > 0 ? { metric: 'hp', value: remHp } : { metric: 'cards', value: 1 },
                deficitSummary:
                  remHp > 0
                    ? `W${waveBefore} T${turnBefore} 剩余 ${remHp.toLocaleString()} HP 未清波`
                    : `W${waveBefore} T${turnBefore} 回合位置不匹配 (${decision.code})`,
              },
            };
          }
          return {
            simPassed: false,
            execSafePassed: false,
            turnsUsed,
            wavePassed: toWavePassedArray(wavePassedMap),
            branchHits,
            failure: {
              wave: waveBefore,
              turn: turnBefore,
              category: 'card_condition_miss',
              deficit: { metric: 'cards', value: 1 },
              deficitSummary: `W${waveBefore} T${turnBefore} 计划步失败: ${decision.code}`,
            },
          };
        }

        if (decision.kind !== 'step') break;
        const v2Action = convertLegacyStepActionToV2(decision.action);
        // Check NP readiness if attack requests NP
        if (v2Action.kind === 'attack') {
          for (const card of v2Action.cards) {
            if (card.card === 'np') {
              const ally = snap.frontline[card.actor];
              const npPercent = ally ? ally.np / 100 : 0;
              if (ally && !isNpReadyWithFgoRounding(npPercent) && !ally.npInfo?.available) {
                const npDeficit = Number(computeNpDeficitWithFgoRounding(npPercent).toFixed(2));
                wavePassedMap.set(waveBefore, { simPassed: false, execSafePassed: false });
                return {
                  simPassed: false,
                  execSafePassed: false,
                  turnsUsed,
                  wavePassed: toWavePassedArray(wavePassedMap),
                  branchHits,
                  failure: {
                    wave: waveBefore,
                    turn: turnBefore,
                    category: 'np_shortfall',
                    deficit: { metric: 'np', value: npDeficit },
                    deficitSummary: `W${waveBefore} T${turnBefore} ${ally.name} 差 ${npDeficit}% NP`,
                  },
                };
              }
            }
          }
        }

        executedActions.push(v2Action);
        linearIndex += 1;

        // Only query the kernel after attack steps or before the next step needs updated wave/NP
        const nextIsEnd = linearIndex >= linearSteps.length;
        const isAttack = v2Action.kind === 'attack';
        const nextIsAttack =
          !nextIsEnd && linearSteps[linearIndex]?.action.type === 'attack';
        if (isAttack || nextIsAttack || nextIsEnd) {
          const stepRes = await this.executeKernelPrefix({
            client,
            input,
            rngKey,
            initialRoll,
            waveRandoms: scenario.waveRandoms,
            actions: executedActions,
            signal,
          });
          if (!stepRes.snapshot || stepRes.failed) {
            return this.buildKernelStepFailure({
              wave: waveBefore,
              turn: turnBefore,
              snap: stepRes.snapshot ?? snap,
              errorCode: stepRes.errorCode,
              branchHits,
              wavePassedMap,
              turnsUsed,
            });
          }
          snap = stepRes.snapshot;
          if (isAttack) {
            const clearedWave = snap.won || snap.wave > waveBefore;
            wavePassedMap.set(waveBefore, {
              simPassed: clearedWave,
              execSafePassed: clearedWave && planExecSafe,
            });
            if (snap.wave !== linearWave) {
              linearWave = snap.wave;
              linearWaveTurn = 1;
            } else {
              linearWaveTurn += 1;
            }
          }
        }
      }
    }

    // Final post-run check
    if (snap.won && !snap.failed) {
      if (config.targetTurnLimit !== undefined && turnsUsed > config.targetTurnLimit) {
        return {
          simPassed: false,
          execSafePassed: false,
          turnsUsed,
          wavePassed: toWavePassedArray(wavePassedMap),
          branchHits,
          failure: {
            wave: snap.wave,
            turn: turnsUsed,
            category: 'over_turn_limit',
            deficit: { metric: 'cards', value: turnsUsed - config.targetTurnLimit },
            deficitSummary: `总回合 ${turnsUsed}T 超过目标上限 ${config.targetTurnLimit}T`,
          },
        };
      }
      return {
        simPassed: true,
        execSafePassed: planExecSafe,
        turnsUsed: Math.max(1, turnsUsed),
        wavePassed: toWavePassedArray(wavePassedMap),
        branchHits,
      };
    }

    const remHp = sumAliveEnemyHp(snap);
    wavePassedMap.set(snap.wave, { simPassed: false, execSafePassed: false });
    return {
      simPassed: false,
      execSafePassed: false,
      turnsUsed: Math.max(1, turnsUsed),
      wavePassed: toWavePassedArray(wavePassedMap),
      branchHits,
      failure: {
        wave: snap.wave,
        turn: Math.max(1, turnsUsed),
        category: remHp > 0 ? 'damage_shortfall' : 'over_turn_limit',
        deficit: remHp > 0 ? { metric: 'hp', value: remHp } : { metric: 'cards', value: 1 },
        deficitSummary:
          remHp > 0
            ? `W${snap.wave} 0.${Math.round(initialRoll / 10)} 乱数剩余 ${remHp.toLocaleString()} HP`
            : `W${snap.wave} 未在计划回合内清波`,
      },
    };
  }

  private evaluateScenarioPureConditional(params: {
    scenario: StressScenario;
    input: StressPlanInput;
    config: StressTestConfig;
    initialRoster: RosterSnapshot;
    servantDecks: Record<string, readonly CardColor[]>;
    planExecSafe: boolean;
  }): SingleScenarioOutcome {
    const { scenario, input, config, initialRoster, servantDecks, planExecSafe } = params;
    const plan = input.conditionalPlan;
    if (!plan || plan.turns.length === 0) {
      return {
        simPassed: true,
        execSafePassed: planExecSafe,
        turnsUsed: 1,
        wavePassed: [{ wave: 1, simPassed: true, execSafePassed: planExecSafe }],
        branchHits: {},
      };
    }

    const roster: RosterSnapshot = {
      frontline: initialRoster.frontline.map((m) => (m ? { ...m } : null)),
      backline: initialRoster.backline.map((m) => (m ? { ...m } : null)),
      retreated: initialRoster.retreated.map((m) => ({ ...m })),
    };

    const allMembers = [...roster.frontline, ...roster.backline].filter(
      (m): m is NonNullable<typeof m> => m !== null,
    );
    const defaultNpUsable: Record<string, boolean | null> = {};
    for (const m of allMembers) {
      defaultNpUsable[m.instanceId] = input.npUsableOverride?.[m.instanceId] ?? true;
    }

    const shuffleRng = createSeededRng(`${scenario.seedHash}:shuffle`);
    const branchHits: Record<string, string> = {};
    const wavePassedMap = new Map<number, { simPassed: boolean; execSafePassed: boolean }>();
    let orderChanged = false;
    const executionLog: BattleObservationSnapshot['executionLog'] = {
      executedGroups: {},
      lastBranchHit: {},
      confirmedSkills: {},
      followUpCount: 0,
      shuffleCountBattle: 0,
      shuffleCountWave: 0,
    };

    for (let turnIdx = 0; turnIdx < plan.turns.length; turnIdx++) {
      const turn = plan.turns[turnIdx];
      let activeHand: CardSlotSnapshot[] = (
        scenario.handsByTurn[turnIdx] ??
        scenario.handsByTurn[scenario.handsByTurn.length - 1] ??
        []
      ).map((c) => ({ ...c }));

      const stars = config.starsByTurn?.[turn.turn];
      const critRates =
        typeof stars === 'number' && isCritGuaranteed(stars)
          ? activeHand.map(() => 100)
          : undefined;

      const obs: BattleObservationSnapshot = {
        progress: {
          totalTurn: turn.turn,
          waveTurn: 1,
          wave: turn.wave,
          totalWaves: plan.totalWaves ?? Math.max(...plan.turns.map((t) => t.wave), 1),
          justChangedWave: turnIdx === 0 || plan.turns[turnIdx - 1]?.wave !== turn.wave,
          stillInPrevWave: false,
          followUpTurn: false,
        },
        roster,
        orderChanged,
        cards: cardSlotSnapshotsToObservedCards(activeHand, roster, critRates),
        npUsable: { ...defaultNpUsable },
        executionLog,
        onAfterOrderChange: ({ swappedOut, swappedIn, rosterAfter }) => {
          const swappedInDeck = servantDecks[swappedIn.instanceId];
          activeHand = remapCardSlotHandAfterOrderChange({
            hand: activeHand,
            swappedOutInstanceId: swappedOut.instanceId,
            swappedInInstanceId: swappedIn.instanceId,
            swappedInServantId: swappedIn.svtId,
            swappedInDeck: swappedInDeck ?? ['quick', 'arts', 'arts', 'buster', 'buster'],
          });
          return {
            cards: cardSlotSnapshotsToObservedCards(activeHand, rosterAfter, critRates),
            npUsable: {
              [swappedIn.instanceId]: defaultNpUsable[swappedIn.instanceId] ?? true,
            },
          };
        },
        onRefreshHand: ({ roster: curRoster, executionLog: curLog }) => {
          if (curLog.shuffleCountBattle > 0) {
            const shuffled = shuffleCardSlotHand({
              deckState: createInitialDeckState(curRoster, servantDecks),
              roster: curRoster,
              servantDecks,
              rng: shuffleRng,
            });
            activeHand = shuffled.hand;
          }
          return {
            cards: cardSlotSnapshotsToObservedCards(activeHand, curRoster, critRates),
            npUsable: { ...defaultNpUsable },
          };
        },
      };

      const evaluation = evaluateConditionalTurn(plan, turnIdx, obs);
      Object.assign(branchHits, evaluation.branchHits);

      if (evaluation.status !== 'completed') {
        return this.buildConditionalEvalFailure({
          wave: turn.wave,
          turn: turn.turn,
          evaluation,
          branchHits,
          wavePassedMap,
          turnsUsed: turn.turn,
        });
      }

      if (evaluation.executedSteps.some((s) => s.type === 'orderChange')) {
        orderChanged = true;
      }
      // Update roster to finalRoster from this turn for multi-turn pure conditional runs
      for (let i = 0; i < 3; i++) {
        roster.frontline[i] = evaluation.finalRoster.frontline[i]
          ? { ...evaluation.finalRoster.frontline[i]! }
          : null;
        roster.backline[i] = evaluation.finalRoster.backline[i]
          ? { ...evaluation.finalRoster.backline[i]! }
          : null;
      }

      wavePassedMap.set(turn.wave, {
        simPassed: true,
        execSafePassed: planExecSafe,
      });
    }

    const turnsUsed = Math.max(...plan.turns.map((t) => t.turn), 1);
    if (config.targetTurnLimit !== undefined && turnsUsed > config.targetTurnLimit) {
      return {
        simPassed: false,
        execSafePassed: false,
        turnsUsed,
        wavePassed: toWavePassedArray(wavePassedMap),
        branchHits,
        failure: {
          wave: plan.turns[plan.turns.length - 1].wave,
          turn: turnsUsed,
          category: 'over_turn_limit',
          deficit: { metric: 'cards', value: turnsUsed - config.targetTurnLimit },
          deficitSummary: `总回合 ${turnsUsed}T 超过目标上限 ${config.targetTurnLimit}T`,
        },
      };
    }

    return {
      simPassed: true,
      execSafePassed: planExecSafe,
      turnsUsed,
      wavePassed: toWavePassedArray(wavePassedMap),
      branchHits,
    };
  }

  private buildObservationFromSnapshot(params: {
    snap: BattleSnapshot;
    roster: RosterSnapshot;
    hand: readonly CardSlotSnapshot[];
    waveTurn: number;
    justChangedWave: boolean;
    orderChanged: boolean;
    executionLog: BattleObservationSnapshot['executionLog'];
    npUsableOverride?: Record<string, boolean | null>;
    starsOverride?: number;
    servantDecks: Record<string, readonly CardColor[]>;
    shuffleRng: () => number;
    onHandUpdated: (nextHand: CardSlotSnapshot[]) => void;
  }): BattleObservationSnapshot {
    const {
      snap,
      roster,
      hand,
      waveTurn,
      justChangedWave,
      orderChanged,
      executionLog,
      npUsableOverride,
      starsOverride,
      servantDecks,
      shuffleRng,
      onHandUpdated,
    } = params;

    const stars = starsOverride ?? snap.stars ?? 0;
    const critRates = isCritGuaranteed(stars) ? hand.map(() => 100) : undefined;
    let currentHand = hand.map((c) => ({ ...c }));

    const npUsable: Record<string, boolean | null> = {};
    for (let i = 0; i < 3; i++) {
      const m = roster.frontline[i];
      const ally = snap.frontline[i];
      if (m) {
        npUsable[m.instanceId] =
          npUsableOverride?.[m.instanceId] ??
          Boolean(
            ally &&
              (isNpReadyWithFgoRounding(ally.np / 100) || ally.npInfo?.available === true),
          );
      }
    }
    for (let i = 0; i < 3; i++) {
      const m = roster.backline[i];
      const backAlly = snap.backline?.[i];
      if (m && !(m.instanceId in npUsable)) {
        npUsable[m.instanceId] =
          npUsableOverride?.[m.instanceId] ??
          (backAlly
            ? isNpReadyWithFgoRounding(backAlly.np / 100) || backAlly.npInfo?.available === true
            : true);
      }
    }

    return {
      progress: {
        totalTurn: snap.turn,
        waveTurn,
        wave: snap.wave,
        totalWaves: snap.totalWaves,
        justChangedWave,
        stillInPrevWave: !justChangedWave && waveTurn > 1,
        followUpTurn: waveTurn > 1,
      },
      enemyRoster: {
        visibleCount: countVisibleEnemies(snap),
        remainingCount: snap.enemyRemaining,
      },
      roster,
      orderChanged,
      cards: cardSlotSnapshotsToObservedCards(currentHand, roster, critRates),
      npUsable,
      executionLog,
      onAfterOrderChange: ({ swappedOut, swappedIn, rosterAfter }) => {
        currentHand = remapCardSlotHandAfterOrderChange({
          hand: currentHand,
          swappedOutInstanceId: swappedOut.instanceId,
          swappedInInstanceId: swappedIn.instanceId,
          swappedInServantId: swappedIn.svtId,
          swappedInDeck:
            servantDecks[swappedIn.instanceId] ?? ['quick', 'arts', 'arts', 'buster', 'buster'],
        });
        onHandUpdated(currentHand);
        return {
          cards: cardSlotSnapshotsToObservedCards(currentHand, rosterAfter, critRates),
          npUsable: {
            [swappedIn.instanceId]: npUsableOverride?.[swappedIn.instanceId] ?? true,
          },
        };
      },
      onRefreshHand: ({ roster: curRoster, executionLog: curLog }) => {
        if (curLog.shuffleCountBattle > 0) {
          const shuffled = shuffleCardSlotHand({
            deckState: createInitialDeckState(curRoster, servantDecks),
            roster: curRoster,
            servantDecks,
            rng: shuffleRng,
          });
          currentHand = shuffled.hand;
          onHandUpdated(currentHand);
        }
        return {
          cards: cardSlotSnapshotsToObservedCards(currentHand, curRoster, critRates),
          npUsable: { ...npUsable },
        };
      },
    };
  }

  private buildConditionalEvalFailure(params: {
    wave: number;
    turn: number;
    evaluation: ReturnType<typeof evaluateConditionalTurn>;
    branchHits: Record<string, string>;
    wavePassedMap: Map<number, { simPassed: boolean; execSafePassed: boolean }>;
    turnsUsed: number;
  }): SingleScenarioOutcome {
    const { wave, turn, evaluation, branchHits, wavePassedMap, turnsUsed } = params;
    wavePassedMap.set(wave, { simPassed: false, execSafePassed: false });
    const reason = evaluation.pauseReason ?? 'conditional_eval_paused';
    const isUnknown = evaluation.status === 'paused_unknown';
    const isNp = !isUnknown && /np/i.test(reason);
    const category: StressFailureCategory = isUnknown
      ? 'branch_unknown'
      : isNp
        ? 'np_shortfall'
        : 'card_condition_miss';
    const deficit: StressFailureDeficit = isNp
      ? { metric: 'np', value: 100 }
      : { metric: 'cards', value: 1 };
    const branchPath = Object.entries(branchHits)
      .map(([k, v]) => `${k}:${v}`)
      .join(' -> ');
    return {
      simPassed: false,
      execSafePassed: false,
      turnsUsed: Math.max(1, turnsUsed),
      wavePassed: toWavePassedArray(wavePassedMap),
      branchHits,
      failure: {
        wave,
        turn,
        category,
        deficit,
        ...(branchPath ? { branchPath } : {}),
        deficitSummary: `W${wave} T${turn} ${reason}`,
      },
    };
  }

  private buildKernelStepFailure(params: {
    wave: number;
    turn: number;
    snap: BattleSnapshot;
    errorCode?: string;
    branchHits: Record<string, string>;
    wavePassedMap: Map<number, { simPassed: boolean; execSafePassed: boolean }>;
    turnsUsed: number;
  }): SingleScenarioOutcome {
    const { wave, turn, snap, errorCode, branchHits, wavePassedMap, turnsUsed } = params;
    wavePassedMap.set(wave, { simPassed: false, execSafePassed: false });
    const code = errorCode ?? 'simulation_failed';
    const isNpFail = /card_unavailable|np/i.test(code);
    const remHp = sumAliveEnemyHp(snap);
    const category: StressFailureCategory = isNpFail
      ? 'np_shortfall'
      : remHp > 0
        ? 'damage_shortfall'
        : 'card_condition_miss';
    const deficit: StressFailureDeficit =
      category === 'damage_shortfall'
        ? { metric: 'hp', value: remHp }
        : category === 'np_shortfall'
          ? { metric: 'np', value: 10 }
          : { metric: 'cards', value: 1 };
    return {
      simPassed: false,
      execSafePassed: false,
      turnsUsed: Math.max(1, turnsUsed),
      wavePassed: toWavePassedArray(wavePassedMap),
      branchHits,
      failure: {
        wave,
        turn,
        category,
        deficit,
        deficitSummary: `W${wave} T${turn} 核执行失败 (${code})`,
      },
    };
  }

  // ============================================================================
  // Main Orchestrator with Chunked Checkpointing & LongTaskCenter Integration
  // ============================================================================

  async runWithStatus(options: StressRunOptions): Promise<StressRunOutcome> {
    const startMs = Date.now();
    const { input, config, longTaskCenter, signal } = options;

    const capabilitySummary: PlanCapabilityStatus = evaluatePlanCapabilityStatus(
      input.conditionalPlan,
      { manifest: RUNTIME_CAPABILITY_MANIFEST },
    );
    const planExecSafe = isCapabilityTierAllowed(capabilitySummary, Boolean(config.p0Only));
    const fingerprint: StressInputFingerprint = computeFingerprintFromPlanInput(
      input,
      config.profile,
      capabilitySummary.capabilityVersion,
    );

    const initialRoster = buildFormationRoster(input.formation, input.partyEditor?.slots);
    const servantDecks = resolveServantDecksForFormation({
      formation: input.formation,
      roster: initialRoster,
      bundle: input.bundle,
      servantDecks: input.servantDecks,
    });

    const turnsToDeal = Math.max(
      config.targetTurnLimit ?? 0,
      input.conditionalPlan?.turns.length ?? 0,
      3,
    );

    const scenarios =
      options.scenarios ??
      generateStressScenarios({
        formation: input.formation,
        partySlots: input.partyEditor?.slots,
        bundle: input.bundle,
        servantDecks,
        config,
        turnsToDeal,
      });

    // Resolve resume checkpoint from either explicit `resumeCheckpoint` or `longTaskCenter`
    let checkpoint: StressRunCheckpointState | null = options.resumeCheckpoint
      ? structuredClone(options.resumeCheckpoint)
      : null;
    let activeTaskId = options.longTaskId;
    let leaseGeneration = 0;
    let pauseRequested = false;
    let cancelRequested = false;

    const shouldUseLongTask =
      Boolean(longTaskCenter) &&
      (config.allowLongTask ?? (scenarios.length > 2000 || Boolean(activeTaskId)));

    if (shouldUseLongTask && longTaskCenter) {
      const scope = input.profileScope ?? { profileId: 'default', region: 'CN' as const };
      const existingTask = activeTaskId ? longTaskCenter.getTask(activeTaskId) : undefined;

      if (existingTask) {
        if (existingTask.status === 'paused') {
          longTaskCenter.resumeTask(existingTask.taskId);
        }
        const saved = existingTask.checkpoint?.stateSnapshot?.stressCheckpoint as
          | StressRunCheckpointState
          | undefined;
        if (saved && existingTask.checkpoint) {
          const verified = longTaskCenter.verifyCheckpointForRecovery({
            checkpoint: existingTask.checkpoint,
            currentScope: scope,
            currentInputVersions: {
              planFingerprint: hashVersionInt(fingerprint.fingerprint),
            },
            currentExecutorVersion: 1,
          });
          if (verified.ok && saved.inputFingerprint === fingerprint.fingerprint) {
            checkpoint = structuredClone(saved);
          }
        }
        activeTaskId = existingTask.taskId;
      } else {
        const created = await longTaskCenter.submitJob({
          taskId: activeTaskId,
          jobType: 'batch_simulate',
          title: `战局压力测试 (${input.planId} · ${config.profile})`,
          scope,
          sessionScope: 'chat',
          modelLabel: 'laplace-local',
          dataScopeSummary: `${config.profile} · ${scenarios.length} scenarios`,
          inputSnapshot: {
            planId: input.planId,
            fingerprint: fingerprint.fingerprint,
            profile: config.profile,
          },
          inputVersion: hashVersionInt(fingerprint.fingerprint),
          executorVersion: 1,
          total: scenarios.length,
          unit: '局',
        });
        activeTaskId = created.taskId;
      }

      longTaskCenter.registerPauseHandler(activeTaskId, () => {
        pauseRequested = true;
      });
      longTaskCenter.registerCancelHandler(activeTaskId, () => {
        cancelRequested = true;
      });

      const claim = await longTaskCenter.claimLease({
        taskId: activeTaskId,
        workerId: `stress-runner-${input.planId}`,
      });
      if (claim.ok) {
        leaseGeneration = claim.generation;
      }
    }

    if (
      !checkpoint ||
      checkpoint.inputFingerprint !== fingerprint.fingerprint ||
      checkpoint.totalScenarios !== scenarios.length
    ) {
      checkpoint = createEmptyCheckpoint(fingerprint.fingerprint, scenarios.length);
    }

    this.uniqueKernelExecutions = checkpoint.uniqueKernelExecutions;

    const client = input.bundle ? (options.client ?? getLaplaceWorkerClient()) : null;
    if (client && input.bundle) {
      await this.ensureKernelReady(client, input, signal);
    }

    const chunkSize = Math.max(1, config.chunkSize ?? 64);
    let chunkIndex = Math.floor(checkpoint.completedCount / chunkSize);

    for (let idx = checkpoint.completedCount; idx < scenarios.length; idx += chunkSize) {
      if (signal?.aborted || cancelRequested) {
        if (shouldUseLongTask && longTaskCenter && activeTaskId) {
          longTaskCenter.cancelTask(activeTaskId);
        }
        return {
          status: 'cancelled',
          checkpoint: structuredClone(checkpoint),
          longTaskId: activeTaskId,
        };
      }

      const end = Math.min(scenarios.length, idx + chunkSize);
      for (let i = idx; i < end; i++) {
        if (signal?.aborted || cancelRequested) {
          if (shouldUseLongTask && longTaskCenter && activeTaskId) {
            longTaskCenter.cancelTask(activeTaskId);
          }
          return {
            status: 'cancelled',
            checkpoint: structuredClone(checkpoint),
            longTaskId: activeTaskId,
          };
        }

        const sc = scenarios[i];
        const outcome =
          client && input.bundle
            ? await this.evaluateScenarioWithKernel({
                scenario: sc,
                input,
                config,
                client,
                initialRoster,
                servantDecks,
                planExecSafe,
                signal,
              })
            : this.evaluateScenarioPureConditional({
                scenario: sc,
                input,
                config,
                initialRoster,
                servantDecks,
                planExecSafe,
              });

        accumulateScenarioOutcome(checkpoint, sc, outcome);
      }

      checkpoint.completedCount = end;
      checkpoint.uniqueKernelExecutions = this.uniqueKernelExecutions;

      const simPassRateSoFar =
        checkpoint.totalWeight > 0 ? checkpoint.simPassWeight / checkpoint.totalWeight : 0;
      const execSafePassRateSoFar =
        checkpoint.totalWeight > 0 ? checkpoint.execSafePassWeight / checkpoint.totalWeight : 0;

      if (shouldUseLongTask && longTaskCenter && activeTaskId && leaseGeneration > 0) {
        longTaskCenter.heartbeat(activeTaskId, leaseGeneration);
        await longTaskCenter.commitUnitProgress({
          taskId: activeTaskId,
          generation: leaseGeneration,
          stepId: 'stress_chunks',
          stageLabel: `压力测试分片 ${chunkIndex + 1}`,
          unitId: `chunk_${chunkIndex}`,
          dedupeKey: `chunk_${chunkIndex}_${end}`,
          nextCursor: end < scenarios.length ? String(end) : null,
          completed: end,
          total: scenarios.length,
          unit: '局',
          summary: `已完成 ${end}/${scenarios.length} 局（模拟通过 ${(simPassRateSoFar * 100).toFixed(1)}%）`,
          statePatch: { stressCheckpoint: structuredClone(checkpoint) },
          inputVersions: { planFingerprint: hashVersionInt(fingerprint.fingerprint) },
          status: end >= scenarios.length ? 'completed' : undefined,
        });
      }

      options.onProgress?.({
        completed: end,
        total: scenarios.length,
        uniqueKernelExecutions: checkpoint.uniqueKernelExecutions,
        simPassRateSoFar,
        execSafePassRateSoFar,
        chunkIndex,
      });

      await options.onChunkComplete?.(chunkIndex, structuredClone(checkpoint));

      const hitStopHook =
        options.stopAfterChunkIndex !== undefined && chunkIndex >= options.stopAfterChunkIndex;

      if ((pauseRequested || hitStopHook) && end < scenarios.length) {
        if (shouldUseLongTask && longTaskCenter && activeTaskId) {
          longTaskCenter.confirmPaused(activeTaskId);
        }
        return {
          status: 'paused',
          checkpoint: structuredClone(checkpoint),
          longTaskId: activeTaskId,
        };
      }

      chunkIndex += 1;
    }

    // Optional Standard profile 0.95 / 1.00 reference rolls comparison (only when bundle present & requested)
    let referenceRolls: StressReferenceRollSummary[] | undefined;
    if (
      config.compareReferenceRolls &&
      client &&
      input.bundle &&
      scenarios.length > 0
    ) {
      referenceRolls = [];
      const refRolls = [900, 950, 1000];
      const probeScenarios = scenarios.slice(0, Math.min(32, scenarios.length));
      for (const roll of refRolls) {
        let wSum = 0;
        let simPass = 0;
        let execPass = 0;
        for (const baseSc of probeScenarios) {
          const refSc: StressScenario = {
            ...baseSc,
            rngMode: 'min_0.9',
            randomRoll: roll,
            waveRandoms: undefined,
          };
          const out = await this.evaluateScenarioWithKernel({
            scenario: refSc,
            input,
            config,
            client,
            initialRoster,
            servantDecks,
            planExecSafe,
            signal,
          });
          wSum += baseSc.weight;
          if (out.simPassed) simPass += baseSc.weight;
          if (out.execSafePassed) execPass += baseSc.weight;
        }
        referenceRolls.push({
          roll,
          simPassRate: wSum > 0 ? roundRate(simPass / wSum) : 0,
          execSafePassRate: wSum > 0 ? roundRate(execPass / wSum) : 0,
        });
      }
    }

    const report = finalizeStressReport({
      planId: input.planId,
      profile: config.profile,
      fingerprint,
      capabilitySummary,
      checkpoint,
      referenceRolls,
      longTaskId: activeTaskId,
      elapsedMs: Math.max(0, Date.now() - startMs),
    });

    return {
      status: 'completed',
      report,
      longTaskId: activeTaskId,
    };
  }

  async run(options: StressRunOptions): Promise<StressReport> {
    const outcome = await this.runWithStatus(options);
    if (outcome.status === 'completed') {
      return outcome.report;
    }
    if (outcome.status === 'paused') {
      throw new StressRunPausedError(outcome.checkpoint, outcome.longTaskId);
    }
    throw new DOMException('Cancelled', 'AbortError');
  }
}

export async function runStressTest(options: StressRunOptions): Promise<StressReport> {
  const runner = new BatchStressRunner();
  return runner.run(options);
}

// ============================================================================
// Accumulation & Finalization Helpers
// ============================================================================

function hashVersionInt(hex: string): number {
  const slice = hex.slice(0, 8);
  const parsed = Number.parseInt(slice, 16);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
}

function roundRate(val: number): number {
  return Number(Math.max(0, Math.min(1, val)).toFixed(6));
}

function toWavePassedArray(
  map: Map<number, { simPassed: boolean; execSafePassed: boolean }>,
): Array<{ wave: number; simPassed: boolean; execSafePassed: boolean }> {
  return [...map.entries()]
    .sort(([a], [b]) => a - b)
    .map(([wave, status]) => ({ wave, ...status }));
}

function createEmptyCheckpoint(
  inputFingerprint: string,
  totalScenarios: number,
): StressRunCheckpointState {
  return {
    version: 1,
    inputFingerprint,
    completedCount: 0,
    totalScenarios,
    totalWeight: 0,
    simPassWeight: 0,
    execSafePassWeight: 0,
    turnsWeightedSum: 0,
    worstTurns: 0,
    uniqueKernelExecutions: 0,
    waveStats: {},
    turnHistogram: {},
    branchCounts: {},
    clusters: {},
  };
}

function accumulateScenarioOutcome(
  cp: StressRunCheckpointState,
  scenario: StressScenario,
  outcome: SingleScenarioOutcome,
): void {
  const w = scenario.weight;
  cp.totalWeight += w;
  if (outcome.simPassed) cp.simPassWeight += w;
  if (outcome.execSafePassed) cp.execSafePassWeight += w;
  cp.turnsWeightedSum += outcome.turnsUsed * w;
  if (outcome.turnsUsed > cp.worstTurns) cp.worstTurns = outcome.turnsUsed;

  const turnKey = String(outcome.turnsUsed);
  const existingTurn = cp.turnHistogram[turnKey];
  if (existingTurn) {
    existingTurn.count += 1;
    existingTurn.weight += w;
  } else {
    cp.turnHistogram[turnKey] = { turns: outcome.turnsUsed, count: 1, weight: w };
  }

  for (const wp of outcome.wavePassed) {
    const wk = String(wp.wave);
    const existingWave = cp.waveStats[wk];
    if (existingWave) {
      existingWave.totalWeight += w;
      existingWave.evaluatedCount += 1;
      if (wp.simPassed) existingWave.simPassWeight += w;
      if (wp.execSafePassed) existingWave.execSafePassWeight += w;
    } else {
      cp.waveStats[wk] = {
        wave: wp.wave,
        simPassWeight: wp.simPassed ? w : 0,
        execSafePassWeight: wp.execSafePassed ? w : 0,
        totalWeight: w,
        evaluatedCount: 1,
      };
    }
  }

  for (const [branchNodeId, branchId] of Object.entries(outcome.branchHits)) {
    const bk = `${branchNodeId}::${branchId}`;
    const existingBranch = cp.branchCounts[bk];
    if (existingBranch) {
      existingBranch.count += 1;
      existingBranch.weight += w;
    } else {
      cp.branchCounts[bk] = { branchNodeId, branchId, count: 1, weight: w };
    }
  }

  if (outcome.failure) {
    const f = outcome.failure;
    const clusterId = `${f.category}:W${f.wave}:T${f.turn}`;
    const minimalSeed: StressMinimalSeed = {
      rngMode: scenario.rngMode === 'sampled' ? 'sampled' : 'min_0.9',
      seedHash: scenario.seedHash,
      handsByTurn: scenario.handsByTurn.map((hand) => hand.map((c) => ({ ...c }))),
      ...(scenario.randomRoll !== undefined ? { randomRoll: scenario.randomRoll } : {}),
      ...(scenario.waveRandoms ? { waveRandoms: { ...scenario.waveRandoms } } : {}),
      failureWave: f.wave,
      failureTurn: f.turn,
      deficitSummary: f.deficitSummary,
    };

    const existing = cp.clusters[clusterId];
    if (!existing) {
      cp.clusters[clusterId] = {
        clusterId,
        wave: f.wave,
        turn: f.turn,
        category: f.category,
        probabilityWeight: w,
        sampleCount: 1,
        worstDeficit: { ...f.deficit },
        minimalSeed,
        suggestedRemedyHint: buildRemedyHint(f.category, f.wave, f.deficit),
        ...(f.branchPath ? { branchPath: f.branchPath } : {}),
      };
    } else {
      existing.probabilityWeight += w;
      existing.sampleCount += 1;
      if (
        f.deficit.value > existing.worstDeficit.value ||
        (f.deficit.value === existing.worstDeficit.value &&
          minimalSeed.seedHash < existing.minimalSeed.seedHash)
      ) {
        existing.worstDeficit = { ...f.deficit };
        existing.minimalSeed = minimalSeed;
        existing.suggestedRemedyHint = buildRemedyHint(f.category, f.wave, f.deficit);
      }
    }
  }
}

function finalizeStressReport(params: {
  planId: string;
  profile: StressTestConfig['profile'];
  fingerprint: StressInputFingerprint;
  capabilitySummary: PlanCapabilityStatus;
  checkpoint: StressRunCheckpointState;
  referenceRolls?: StressReferenceRollSummary[];
  longTaskId?: string;
  elapsedMs: number;
}): StressReport {
  const {
    planId,
    profile,
    fingerprint,
    capabilitySummary,
    checkpoint,
    referenceRolls,
    longTaskId,
    elapsedMs,
  } = params;
  const totalW = checkpoint.totalWeight > 0 ? checkpoint.totalWeight : 1;

  const wavePassRates: StressWavePassRate[] = Object.values(checkpoint.waveStats)
    .sort((a, b) => a.wave - b.wave)
    .map((ws) => {
      const denom = ws.totalWeight > 0 ? ws.totalWeight : 1;
      return {
        wave: ws.wave,
        simPassRate: roundRate(ws.simPassWeight / denom),
        execSafePassRate: roundRate(ws.execSafePassWeight / denom),
        evaluatedCount: ws.evaluatedCount,
      };
    });

  const turnDistribution: StressTurnDistributionEntry[] = Object.values(checkpoint.turnHistogram)
    .sort((a, b) => a.turns - b.turns)
    .map((ts) => ({
      turns: ts.turns,
      count: ts.count,
      probability: roundRate(ts.weight / totalW),
    }));

  const failureClusters: StressFailureCluster[] = Object.values(checkpoint.clusters)
    .map((cl) => ({
      clusterId: cl.clusterId,
      wave: cl.wave,
      turn: cl.turn,
      category: cl.category,
      probability: roundRate(cl.probabilityWeight / totalW),
      sampleCount: cl.sampleCount,
      worstDeficit: { ...cl.worstDeficit },
      minimalSeed: structuredClone(cl.minimalSeed),
      suggestedRemedyHint: cl.suggestedRemedyHint,
      ...(cl.branchPath ? { branchPath: cl.branchPath } : {}),
    }))
    .sort(
      (a, b) =>
        b.probability - a.probability ||
        a.wave - b.wave ||
        a.turn - b.turn ||
        a.clusterId.localeCompare(b.clusterId),
    );

  const branchStats: StressBranchStat[] = Object.values(checkpoint.branchCounts)
    .map((bs) => ({
      branchNodeId: bs.branchNodeId,
      branchId: bs.branchId,
      count: bs.count,
      rate: roundRate(bs.weight / totalW),
    }))
    .sort(
      (a, b) =>
        a.branchNodeId.localeCompare(b.branchNodeId) ||
        b.count - a.count ||
        a.branchId.localeCompare(b.branchId),
    );

  return {
    schemaVersion: 1,
    planId,
    createdAt: new Date().toISOString(),
    fingerprint,
    chaldeaDataVersion: fingerprint.chaldeaDataVersion,
    capabilityVersion: fingerprint.capabilityVersion,
    profile,
    totalScenarios: checkpoint.completedCount,
    uniqueKernelExecutions: checkpoint.uniqueKernelExecutions,
    simPassRate: roundRate(checkpoint.simPassWeight / totalW),
    execSafePassRate: roundRate(checkpoint.execSafePassWeight / totalW),
    worstTurns: checkpoint.worstTurns,
    avgTurns: Number((checkpoint.turnsWeightedSum / totalW).toFixed(4)),
    wavePassRates,
    turnDistribution,
    failureClusters,
    capabilitySummary,
    ...(branchStats.length > 0 ? { branchStats } : {}),
    ...(referenceRolls ? { referenceRolls } : {}),
    ...(longTaskId ? { longTaskId } : {}),
    elapsedMs,
  };
}
