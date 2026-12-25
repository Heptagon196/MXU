import type {
  BattleObservationSnapshot,
  CardColor,
  CardPickResult,
  CardPickRule,
  CardSlotRequirement,
  MemberRef,
  ObservedCard,
  PickCardsInstruction,
  PickedCardChoice,
  ServantCombatMeta,
} from './conditionalBattle';
import type { Formation } from './formation';
import {
  computeDamageRollKillRate,
  isCritGuaranteed,
  isNpReadyWithFgoRounding,
} from './handProbability';
import { getLaplaceWorkerClient, type LaplaceWorkerClient } from './laplace/laplaceWorkerClient';
import type {
  BattleEnvironmentConfig,
  BattleInputBundle,
  BattleRecorderEntry,
  BattleSnapshot,
  BattleStepAction,
} from './laplace/types';

export type CardOrderObjective =
  | 'max_min_damage'
  | 'max_avg_damage'
  | 'max_kill_prob_then_np'
  | 'max_np_gain'
  | 'max_stars_gain';

export type CardOrderCritMode = 'guaranteed_only' | 'expected_crit' | 'all_crit' | 'none';

export type ChainKind = 'buster_chain' | 'arts_chain' | 'quick_chain' | 'mighty_chain' | 'none';

export interface KernelCardCandidate {
  /** Frontline actor index (0..2). */
  actor: number;
  /** Face card index (0..4) or `'np'`. */
  card: number | 'np';
  /** Numeric FGO card type: 1=Arts, 2=Buster, 3=Quick. */
  cardType: number;
  /** Crit rate in percent (0..100) for face cards; ignored for NP. */
  critRate?: number;
  /** Optional display name of the servant for readable sequence labels. */
  actorName?: string;
  /** Optional command code identifier so cards with distinct CCs are never deduplicated as identical. */
  commandCodeId?: string | number | null;
}

export interface RankedCardOrderEntry {
  rank: number;
  /** Ordered 3-card sequence executed on the turn. */
  cards: Array<{
    actor: number;
    card: number | 'np';
    cardType: number;
    color: CardColor;
    critical: boolean;
    critRate?: number;
    actorName?: string;
  }>;
  /** Human-readable sequence label, e.g. `美杜莎:B → 美杜莎:A → 美杜莎:NP`. */
  label: string;
  chainKind: ChainKind;
  isBraveChain: boolean;
  extraMultiplier: 0 | 2 | 3.5;
  npCount: number;
  /** Guaranteed 0.9x floor damage (non-crit unless crit is guaranteed / forced). */
  lowDamage: number;
  /** Expected average damage (1.0x roll, weighted by per-card crit probability when `expected_crit`). */
  avgDamage: number;
  /** Peak 1.1x ceiling damage. */
  highDamage: number;
  /** Kill probability under uniform [0.9, 1.1) roll against `targetHp` (1 when targetHp <= 0). */
  killProbability: number;
  npGain: number;
  starsGain: number;
  overkillHits: number;
  /** True when kernel or analytical simulation confirmed target enemy HP reached 0. */
  targetKilled?: boolean;
}

export interface CardOrderRankingReport {
  engine: 'laplace_kernel' | 'analytical_formula';
  objective: CardOrderObjective;
  critMode: CardOrderCritMode;
  targetHp: number;
  /** Total raw ordered 3-card permutations P(M, 3) before symmetry deduplication. */
  totalPermutations: number;
  /** Distinct permutations actually evaluated after symmetry deduplication. */
  evaluatedPermutations: number;
  /** Top-ranked ordered 3-card sequences according to `objective`. */
  topOrders: RankedCardOrderEntry[];
  /** Best sequence for 0.9x guaranteed minimum damage. */
  bestForMinDamage: RankedCardOrderEntry | null;
  /** Best sequence for expected average damage. */
  bestForAvgDamage: RankedCardOrderEntry | null;
  /** Best sequence for NP gain (preferring guaranteed-kill sequences when targetHp > 0). */
  bestForNpGain: RankedCardOrderEntry | null;
  /** Best sequence for star generation. */
  bestForStarsGain: RankedCardOrderEntry | null;
  /** Warnings or modeling assumptions surfaced to the caller / AI. */
  notes: string[];
}

export function cardTypeToColor(cardType: number): CardColor {
  if (cardType === 1) return 'arts';
  if (cardType === 2) return 'buster';
  if (cardType === 3) return 'quick';
  return 'unknown';
}

export function colorToCardType(color: CardColor): number {
  if (color === 'arts') return 1;
  if (color === 'buster') return 2;
  if (color === 'quick') return 3;
  return 0;
}

function colorShortTag(color: CardColor): string {
  if (color === 'buster') return 'B';
  if (color === 'arts') return 'A';
  if (color === 'quick') return 'Q';
  return '?';
}

export function classifyThreeCardChain(
  cards: ReadonlyArray<{ actor: number; cardType: number }>,
): { chainKind: ChainKind; isBraveChain: boolean; extraMultiplier: 0 | 2 | 3.5 } {
  const types = cards.map((c) => c.cardType);
  const allBuster = types.length === 3 && types.every((t) => t === 2);
  const allArts = types.length === 3 && types.every((t) => t === 1);
  const allQuick = types.length === 3 && types.every((t) => t === 3);
  const hasB = types.includes(2);
  const hasA = types.includes(1);
  const hasQ = types.includes(3);
  const isMighty = types.length === 3 && hasB && hasA && hasQ;

  const chainKind: ChainKind = allBuster
    ? 'buster_chain'
    : allArts
      ? 'arts_chain'
      : allQuick
        ? 'quick_chain'
        : isMighty
          ? 'mighty_chain'
          : 'none';

  const isBraveChain =
    cards.length === 3 && cards[0].actor === cards[1].actor && cards[1].actor === cards[2].actor;
  const isSameColor = allBuster || allArts || allQuick;
  const extraMultiplier: 0 | 2 | 3.5 = isBraveChain ? (isSameColor ? 3.5 : 2) : 0;
  return { chainKind, isBraveChain, extraMultiplier };
}

function formatCardOrderLabel(
  cards: ReadonlyArray<{
    actor: number;
    card: number | 'np';
    color: CardColor;
    critical: boolean;
    actorName?: string;
  }>,
): string {
  return cards
    .map((c) => {
      const who = c.actorName || `S${c.actor + 1}`;
      const kind = c.card === 'np' ? `NP(${colorShortTag(c.color)})` : `${colorShortTag(c.color)}${c.critical ? '*' : ''}`;
      return `${who}:${kind}`;
    })
    .join(' → ');
}

function compareByObjective(
  a: RankedCardOrderEntry,
  b: RankedCardOrderEntry,
  objective: CardOrderObjective,
): number {
  if (objective === 'max_min_damage') {
    return (
      b.lowDamage - a.lowDamage ||
      b.avgDamage - a.avgDamage ||
      b.npGain - a.npGain ||
      b.starsGain - a.starsGain
    );
  }
  if (objective === 'max_avg_damage') {
    return (
      b.avgDamage - a.avgDamage ||
      b.lowDamage - a.lowDamage ||
      b.npGain - a.npGain ||
      b.starsGain - a.starsGain
    );
  }
  if (objective === 'max_kill_prob_then_np') {
    const aGuaranteed = a.killProbability >= 1 - 1e-9 ? 1 : 0;
    const bGuaranteed = b.killProbability >= 1 - 1e-9 ? 1 : 0;
    return (
      bGuaranteed - aGuaranteed ||
      b.killProbability - a.killProbability ||
      b.npGain - a.npGain ||
      b.lowDamage - a.lowDamage ||
      b.starsGain - a.starsGain
    );
  }
  if (objective === 'max_np_gain') {
    return (
      b.npGain - a.npGain ||
      b.lowDamage - a.lowDamage ||
      b.avgDamage - a.avgDamage ||
      b.starsGain - a.starsGain
    );
  }
  return (
    b.starsGain - a.starsGain ||
    b.lowDamage - a.lowDamage ||
    b.avgDamage - a.avgDamage ||
    b.npGain - a.npGain
  );
}

function finalizeRankingReport(params: {
  engine: 'laplace_kernel' | 'analytical_formula';
  objective: CardOrderObjective;
  critMode: CardOrderCritMode;
  targetHp: number;
  totalPermutations: number;
  evaluatedPermutations: number;
  entries: RankedCardOrderEntry[];
  topK: number;
  notes: string[];
}): CardOrderRankingReport {
  const { entries, objective, topK } = params;
  const sorted = [...entries].sort((a, b) => compareByObjective(a, b, objective));
  const ranked = sorted.slice(0, Math.max(1, topK)).map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));

  const pickBest = (obj: CardOrderObjective): RankedCardOrderEntry | null => {
    if (entries.length === 0) return null;
    const best = [...entries].sort((a, b) => compareByObjective(a, b, obj))[0];
    return { ...best, rank: 1 };
  };

  return {
    engine: params.engine,
    objective: params.objective,
    critMode: params.critMode,
    targetHp: params.targetHp,
    totalPermutations: params.totalPermutations,
    evaluatedPermutations: params.evaluatedPermutations,
    topOrders: ranked,
    bestForMinDamage: pickBest('max_min_damage'),
    bestForAvgDamage: pickBest('max_avg_damage'),
    bestForNpGain: pickBest(params.targetHp > 0 ? 'max_kill_prob_then_np' : 'max_np_gain'),
    bestForStarsGain: pickBest('max_stars_gain'),
    notes: params.notes,
  };
}

function findLastAttackEntry(snap: BattleSnapshot): BattleRecorderEntry | null {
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

function resolveTargetEnemyHp(snap: BattleSnapshot, targetEnemy?: number): number {
  const enemies = (snap.enemies ?? []).filter((e): e is NonNullable<typeof e> => e !== null && e.alive !== false && e.hp > 0);
  if (enemies.length === 0) return 0;
  if (typeof targetEnemy === 'number') {
    const exact = enemies.find((e) => e.slot === targetEnemy);
    if (exact) return exact.hp;
  }
  const targeted = enemies.find((e) => e.targeted);
  return targeted?.hp ?? enemies[0].hp;
}

function buildKernelCandidatePool(
  snap: BattleSnapshot,
  dealtFaceCards?: readonly KernelCardCandidate[],
  usableNpActors?: readonly number[],
  starsOverride?: number,
): KernelCardCandidate[] {
  const stars = typeof starsOverride === 'number' ? starsOverride : (snap.stars ?? 0);
  const guaranteedCrit = isCritGuaranteed(stars);
  const actorNames = new Map<number, string>();
  snap.frontline.forEach((ally, idx) => {
    if (ally) actorNames.set(idx, ally.name);
  });

  const faces: KernelCardCandidate[] = dealtFaceCards
    ? dealtFaceCards.map((c) => ({
        ...c,
        critRate: guaranteedCrit ? 100 : (c.critRate ?? 0),
        actorName: c.actorName ?? actorNames.get(c.actor),
      }))
    : (snap.cards ?? [])
        .filter((c) => c.cardIndex !== 'np' && c.available)
        .slice(0, 5)
        .map((c) => ({
          actor: c.actor,
          card: c.cardIndex as number,
          cardType: c.cardType,
          critRate: guaranteedCrit ? 100 : (c.critRate ?? 0),
          actorName: actorNames.get(c.actor),
          commandCodeId: c.commandCodeIcon ?? null,
        }));

  const npActors =
    usableNpActors !== undefined
      ? [...new Set(usableNpActors)]
      : snap.frontline
          .map((ally, idx) => ({ ally, idx }))
          .filter(
            ({ ally }) =>
              ally !== null &&
              ally.npInfo?.available !== false &&
              !ally.npInfo?.sealed &&
              isNpReadyWithFgoRounding(ally.np / 100),
          )
          .map(({ idx }) => idx);

  const nps: KernelCardCandidate[] = [];
  for (const actorIdx of npActors) {
    const ally = snap.frontline[actorIdx];
    const snapNpCard = (snap.cards ?? []).find((c) => c.actor === actorIdx && c.cardIndex === 'np');
    const cardType = ally?.npInfo?.cardType ?? snapNpCard?.cardType ?? 2;
    nps.push({
      actor: actorIdx,
      card: 'np',
      cardType,
      critRate: 0,
      actorName: actorNames.get(actorIdx),
    });
  }

  return [...faces, ...nps];
}

export interface RankCardOrdersKernelParams {
  /** Reuse an existing Laplace kernel session, OR pass `bundle` + `formation` to spawn a temporary one. */
  sessionId?: string;
  snapshot?: BattleSnapshot;
  bundle?: BattleInputBundle;
  formation?: Formation;
  /** Optional pre-attack skill / orderChange / target steps to execute before ranking cards. */
  preAttackActions?: readonly BattleStepAction[];
  environment?: Partial<BattleEnvironmentConfig>;
  /** Exact 5 dealt face cards (defaults to first 5 available face cards on the snapshot). */
  dealtFaceCards?: readonly KernelCardCandidate[];
  /** Optional override for which frontline actors (0..2) currently have usable NP. */
  usableNpActors?: readonly number[];
  /** Optional enemy slot (0..5) to target. */
  targetEnemy?: number;
  /** Optional crit stars override (if >= 50, all face cards become 100% crit). */
  starsAvailable?: number;
  objective?: CardOrderObjective;
  critMode?: CardOrderCritMode;
  topK?: number;
  /** Require at least this many NPs in every evaluated sequence (default 0). */
  minNpCount?: number;
  client?: LaplaceWorkerClient;
  signal?: AbortSignal;
}

/**
 * Exhaustively ranks ALL legal ordered 3-card permutations `P(M, 3)` on the real headless Laplace kernel!
 * Uses symmetry deduplication (identical actor + cardType + critFlag + commandCode) and `undo`/`rewind`
 * so the caller's session is left untouched after evaluation.
 */
export async function rankCardOrdersOnKernel(
  params: RankCardOrdersKernelParams,
): Promise<CardOrderRankingReport> {
  const client = params.client ?? getLaplaceWorkerClient();
  const objective: CardOrderObjective = params.objective ?? 'max_min_damage';
  const critMode: CardOrderCritMode = params.critMode ?? 'guaranteed_only';
  const topK = params.topK ?? 5;
  const minNpCount = params.minNpCount ?? 0;

  let sessionId = params.sessionId;
  let ownsSession = false;
  let snap = params.snapshot;
  let baseTraceLength = snap?.trace?.length ?? 0;

  if (!sessionId) {
    if (!params.bundle || !params.formation) {
      throw new Error('rankCardOrdersOnKernel requires either (sessionId + snapshot) or (bundle + formation)');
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
      },
      params.signal,
    );
    sessionId = created.sessionId;
    ownsSession = true;
    snap = created.snapshot;
    baseTraceLength = snap.trace?.length ?? 0;
  }

  try {
    if (params.preAttackActions && params.preAttackActions.length > 0) {
      for (const action of params.preAttackActions) {
        const res = await client.step(sessionId, action, params.signal);
        snap = res.snapshot;
        baseTraceLength = res.traceLength;
      }
    }
    if (!snap) {
      throw new Error('rankCardOrdersOnKernel missing battle snapshot');
    }

    const pool = buildKernelCandidatePool(
      snap,
      params.dealtFaceCards,
      params.usableNpActors,
      params.starsAvailable,
    );
    const targetHp = resolveTargetEnemyHp(snap, params.targetEnemy);
    const notes: string[] = [];

    if (pool.length < 3) {
      return finalizeRankingReport({
        engine: 'laplace_kernel',
        objective,
        critMode,
        targetHp,
        totalPermutations: 0,
        evaluatedPermutations: 0,
        entries: [],
        topK,
        notes: ['可用指令卡不足 3 张，无法枚举完整 3 卡排列'],
      });
    }

    const m = pool.length;
    let totalPermutations = 0;
    let evaluatedPermutations = 0;
    const seenKeys = new Set<string>();
    const entries: RankedCardOrderEntry[] = [];

    const effectiveCritProb = (card: KernelCardCandidate, hasQuickBonus: boolean): number => {
      if (card.card === 'np') return 0;
      if (critMode === 'none') return 0;
      if (critMode === 'all_crit') return 1;
      const basePct = Math.max(0, Math.min(100, card.critRate ?? 0));
      const boostedPct = Math.min(100, basePct + (hasQuickBonus ? 20 : 0));
      if (critMode === 'guaranteed_only') {
        return boostedPct >= 100 ? 1 : 0;
      }
      return boostedPct / 100;
    };

    const runAttackAndUndo = async (
      attackCards: Array<{ actor: number; card: number | 'np'; critical: boolean }>,
    ) => {
      const stepRes = await client.step(
        sessionId!,
        {
          kind: 'attack',
          cards: attackCards,
          ...(params.targetEnemy !== undefined ? { enemy: params.targetEnemy } : {}),
        },
        params.signal,
      );
      const entry = findLastAttackEntry(stepRes.snapshot);
      const killed =
        stepRes.snapshot.won ||
        stepRes.snapshot.enemyRemaining < snap!.enemyRemaining ||
        (params.targetEnemy !== undefined &&
          (stepRes.snapshot.enemies.find((e) => e?.slot === params.targetEnemy)?.hp ?? 0) <= 0);

      // Restore exact pre-attack state cleanly
      if (typeof client.undo === 'function') {
        await client.undo(sessionId!, params.signal);
      } else {
        await client.rewind(sessionId!, baseTraceLength, params.signal);
      }

      return {
        lowDamage: entry?.lowDamage ?? 0,
        avgDamage: entry?.avgDamage ?? entry?.lowDamage ?? 0,
        highDamage: entry?.highDamage ?? entry?.avgDamage ?? entry?.lowDamage ?? 0,
        npGain: entry?.npGain ?? 0,
        starsGain: entry?.starsGain ?? 0,
        overkillHits: entry?.overkillHits ?? 0,
        targetKilled: killed,
      };
    };

    for (let i = 0; i < m; i++) {
      for (let j = 0; j < m; j++) {
        if (j === i) continue;
        for (let k = 0; k < m; k++) {
          if (k === i || k === j) continue;
          if (params.signal?.aborted) break;

          const seq = [pool[i], pool[j], pool[k]];
          const npCount = seq.filter((c) => c.card === 'np').length;
          if (npCount < minNpCount) continue;
          totalPermutations += 1;

          const { chainKind, isBraveChain, extraMultiplier } = classifyThreeCardChain(seq);
          const hasQuickFirstBonus = seq[0].cardType === 3 || chainKind === 'mighty_chain';
          const critProbs = seq.map((c) => effectiveCritProb(c, hasQuickFirstBonus));

          // Symmetry deduplication key: same actor, card kind (face vs np), cardType, effective crit prob, and CC
          const symKey = seq
            .map(
              (c, pos) =>
                `${c.actor}:${c.card === 'np' ? 'np' : 'f'}:${c.cardType}:${Math.round(critProbs[pos] * 100)}:${c.commandCodeId ?? ''}`,
            )
            .join('|');
          if (seenKeys.has(symKey)) continue;
          seenKeys.add(symKey);
          evaluatedPermutations += 1;

          let lowDamage = 0;
          let avgDamage = 0;
          let highDamage = 0;
          let npGain = 0;
          let starsGain = 0;
          let overkillHits = 0;
          let targetKilled = false;
          const displayCritFlags = critProbs.map((p) => p >= 1 - 1e-9);

          if (critMode === 'expected_crit' && critProbs.some((p) => p > 0 && p < 1)) {
            // Exact expectation over all 2^r partial-crit combinations (r <= 3, at most 8 combos)
            const uncertainPositions = [0, 1, 2].filter((pos) => critProbs[pos] > 0 && critProbs[pos] < 1);
            const comboCount = 1 << uncertainPositions.length;
            let minLow = Number.POSITIVE_INFINITY;
            let maxHigh = 0;
            let expAvg = 0;
            let expNp = 0;
            let expStars = 0;
            let expOk = 0;
            let allKilled = true;

            for (let mask = 0; mask < comboCount; mask++) {
              const critFlags = [...displayCritFlags];
              let prob = 1;
              for (let bit = 0; bit < uncertainPositions.length; bit++) {
                const pos = uncertainPositions[bit];
                const isCrit = Boolean(mask & (1 << bit));
                critFlags[pos] = isCrit;
                prob *= isCrit ? critProbs[pos] : 1 - critProbs[pos];
              }
              const res = await runAttackAndUndo(
                seq.map((c, pos) => ({ actor: c.actor, card: c.card, critical: critFlags[pos] })),
              );
              if (res.lowDamage < minLow) minLow = res.lowDamage;
              if (res.highDamage > maxHigh) maxHigh = res.highDamage;
              expAvg += prob * res.avgDamage;
              expNp += prob * res.npGain;
              expStars += prob * res.starsGain;
              expOk += prob * res.overkillHits;
              if (!res.targetKilled) allKilled = false;
            }
            lowDamage = Number.isFinite(minLow) ? minLow : 0;
            avgDamage = Math.round(expAvg);
            highDamage = maxHigh;
            npGain = Number(expNp.toFixed(2));
            starsGain = Number(expStars.toFixed(2));
            overkillHits = Number(expOk.toFixed(2));
            targetKilled = allKilled;
          } else {
            const res = await runAttackAndUndo(
              seq.map((c, pos) => ({ actor: c.actor, card: c.card, critical: displayCritFlags[pos] })),
            );
            lowDamage = res.lowDamage;
            avgDamage = res.avgDamage;
            highDamage = res.highDamage;
            npGain = res.npGain;
            starsGain = res.starsGain;
            overkillHits = res.overkillHits;
            targetKilled = res.targetKilled;
          }

          const mappedCards = seq.map((c, pos) => ({
            actor: c.actor,
            card: c.card,
            cardType: c.cardType,
            color: cardTypeToColor(c.cardType),
            critical: displayCritFlags[pos],
            critRate: c.card === 'np' ? 0 : Math.round(critProbs[pos] * 100),
            actorName: c.actorName,
          }));

          entries.push({
            rank: 0,
            cards: mappedCards,
            label: formatCardOrderLabel(mappedCards),
            chainKind,
            isBraveChain,
            extraMultiplier,
            npCount,
            lowDamage,
            avgDamage,
            highDamage,
            killProbability: computeDamageRollKillRate(lowDamage, highDamage, targetHp),
            npGain,
            starsGain,
            overkillHits,
            targetKilled,
          });
        }
      }
    }

    if (critMode === 'guaranteed_only') {
      notes.push('仅对暴击率达到 100%（含绿首卡/Mighty Chain +20% 补正或 ≥50 星）的普攻卡计入暴击伤害，确保 0.9× 下界保守可靠。');
    } else if (critMode === 'expected_crit') {
      notes.push('已对非 0%/100% 暴击率普攻卡按 2^k 精确展开暴击期望；lowDamage 仍取最差未暴击 0.9× 下界。');
    }

    return finalizeRankingReport({
      engine: 'laplace_kernel',
      objective,
      critMode,
      targetHp,
      totalPermutations,
      evaluatedPermutations,
      entries,
      topK,
      notes,
    });
  } finally {
    if (ownsSession && sessionId) {
      try {
        await client.disposeSession(sessionId);
      } catch {
        // Ignore cleanup failures
      }
    }
  }
}

// ============================================================
// Exact Analytical FGO Card Damage Formula (Zero-Worker Mode)
// Matches upstream/chaldea/lib/app/battle/utils/battle_utils.dart
// ============================================================

export type GrandClassScoreKind =
  | 'saber'
  | 'archer'
  | 'lancer'
  | 'rider'
  | 'caster'
  | 'assassin'
  | 'berserker'
  | 'extra1'
  | 'extra2';

export interface AnalyticalServantProfile {
  /** Frontline actor index (0..2). */
  actor: number;
  name?: string;
  /**
   * Optional Grand Class Score active in a Grand Battle (冠位戴冠战/研钻战).
   * Models order-dependent Grand Score passives from master data (`classBoards.json` 10001..10009):
   * e.g. Grand Saber `魔力放出（剣）` (+50% Q/A/B & +100% EX stacking before each attack in Brave Chain),
   * Grand Berserker `標的破壊` (-20% DEF/hit), Grand Lancer `一刺にて城を穿つ` (NP-before +50% powerMod), etc.
   */
  grandClass?: GrandClassScoreKind;
  /** Final ATK including CE, Fou, Class/Grand Board flat ATK (note Grand Servants get +1000 base ATK). */
  atk: number;
  /** Class attack multiplier (e.g. Saber/Rider/MoonCancer=1.0, Archer=0.95, Lancer=1.05, Caster/Assassin=0.9, Berserker/Ruler/Avenger=1.1). */
  classAttackCorrection?: number;
  /** Class advantage multiplier vs target (e.g. 2.0, 1.5, 1.0, 0.5). */
  classAdvantage?: number;
  /** Attribute advantage multiplier vs target (1.1, 1.0, 0.9). */
  attributeAdvantage?: number;
  /** Total ATK up - enemy DEF up (decimal, e.g. 0.4 for +40%). */
  attackBuff?: number;
  /** Per-color card performance buffs (decimal, e.g. 0.5 for +50%). */
  busterBuff?: number;
  artsBuff?: number;
  quickBuff?: number;
  /** Total crit damage buff (decimal, e.g. 1.0 for +100%). */
  critDamageBuff?: number;
  /** Total NP damage buff (decimal, e.g. 0.8 for +80%). */
  npDamageBuff?: number;
  /** Total Powermod / Special Attack buff (decimal, e.g. 0.5 for +50%). */
  powerModBuff?: number;
  /** Extra card performance buff (decimal, e.g. 0.5 for +50% from class board). */
  extraBuff?: number;
  /** Flat damage plus (e.g. Divinity +200). */
  damagePlus?: number;
  /** Noble Phantasm multiplier (decimal, e.g. 6.0 for 600% ST Buster, 9.0 for 900% ST Arts, 12.0 for 1200% ST Quick, 3.0 for 300% AoE Buster). */
  npMultiplier?: number;
  /** Optional NP supereffective (特攻倍率, e.g. 1.5 for 150%; default 1.0). */
  npSpecialAttackRate?: number;
  /** Optional incremental bonus multiplier per Overcharge stage above OC1 (e.g. +0.25 per OC step on powermod/card buff). */
  npOverchargeBonusPerStep?: number;
  /** Optional NP color if this servant has a usable NP. */
  npColor?: CardColor;
  /** Base NP gain per hit (for approximate relative NP refund tie-breaking). */
  baseNpGainRate?: number;
}

export interface AnalyticalCardInput {
  actor: number;
  card: number | 'np';
  color: CardColor;
  /** Crit rate in percent (0..100) for face cards. */
  critRate?: number;
  /** Optional per-card extra crit damage buff (e.g. Command Code +25% crit -> 0.25). */
  cardCritDamageBuff?: number;
  /** Optional per-card flat powermod (e.g. Command Code +20% trait -> 0.2). */
  cardPowerModBuff?: number;
  commandCodeId?: string | number | null;
}

export interface RankCardOrdersAnalyticalParams {
  servants: readonly AnalyticalServantProfile[];
  cards: readonly AnalyticalCardInput[];
  targetHp?: number;
  starsAvailable?: number;
  /** Optional battle-level flag: enables Grand Score passives when servants declare `grandClass` (default true if any servant sets `grandClass`). */
  grandBattle?: boolean;
  objective?: CardOrderObjective;
  critMode?: CardOrderCritMode;
  topK?: number;
  minNpCount?: number;
}

const FGO_ATTACK_RATE = 0.23;

const CARD_POSITION_CORRECTION: Record<number, readonly [number, number, number]> = {
  1: [1.0, 1.2, 1.4], // Arts
  2: [1.5, 1.8, 2.1], // Buster
  3: [0.8, 0.96, 1.12], // Quick
};

const NP_GAIN_POSITION_CORRECTION: Record<number, readonly [number, number, number]> = {
  1: [3.0, 4.5, 6.0], // Arts
  2: [0.0, 0.0, 0.0], // Buster
  3: [1.0, 1.5, 2.0], // Quick
};

const STAR_GEN_POSITION_CORRECTION: Record<number, readonly [number, number, number]> = {
  1: [0.0, 0.0, 0.0], // Arts
  2: [0.1, 0.15, 0.2], // Buster
  3: [0.8, 1.3, 1.8], // Quick
};

/**
 * Exact analytical FGO 3-card damage & refund formula optimizer (zero-worker, instant).
 * Directly mirrors `upstream/chaldea/lib/app/battle/utils/battle_utils.dart` lines 26–110:
 * - Card base & position multipliers (B: 1.5/1.8/2.1, A: 1.0/1.2/1.4, Q: 0.8/0.96/1.12)
 * - First-card bonuses (+0.5 Buster ATK, +1.0 Arts NP, +20% Quick crit rate & star gen)
 * - 7th Anniversary Mighty Chain (all 3 first-card bonuses) & Quick Chain (+20 stars)
 * - Buster Chain (+0.2 * ATK flat per normal Buster card, excluding NP & Extra)
 * - Brave Chain Extra card (3.5x same-color, 2.0x mixed/Mighty, inherits Buster First / Mighty +0.5)
 * - NP ignores position multiplier, first-card bonus, Buster Chain bonus, and crit, while gaining OC steps
 * - Exact uniform `[0.9, 1.1)` damage roll bounds & per-card crit expectation
 */
export function rankCardOrdersAnalytical(
  params: RankCardOrdersAnalyticalParams,
): CardOrderRankingReport {
  const objective: CardOrderObjective = params.objective ?? 'max_min_damage';
  const critMode: CardOrderCritMode = params.critMode ?? 'expected_crit';
  const topK = params.topK ?? 5;
  const minNpCount = params.minNpCount ?? 0;
  const targetHp = params.targetHp ?? 0;
  const guaranteedCritAll = isCritGuaranteed(params.starsAvailable);

  const servantMap = new Map<number, AnalyticalServantProfile>();
  for (const s of params.servants) {
    servantMap.set(s.actor, s);
  }

  const pool = params.cards.map((c) => ({
    ...c,
    cardType: colorToCardType(c.color),
    critRate: c.card === 'np' ? 0 : guaranteedCritAll ? 100 : (c.critRate ?? 0),
    actorName: servantMap.get(c.actor)?.name,
  }));

  if (pool.length < 3) {
    return finalizeRankingReport({
      engine: 'analytical_formula',
      objective,
      critMode,
      targetHp,
      totalPermutations: 0,
      evaluatedPermutations: 0,
      entries: [],
      topK,
      notes: ['可用指令卡不足 3 张，无法枚举完整 3 卡排列'],
    });
  }

  const m = pool.length;
  let totalPermutations = 0;
  let evaluatedPermutations = 0;
  const seenKeys = new Set<string>();
  const entries: RankedCardOrderEntry[] = [];

  const getColorBuff = (svt: AnalyticalServantProfile, cardType: number): number => {
    if (cardType === 1) return svt.artsBuff ?? 0;
    if (cardType === 2) return svt.busterBuff ?? 0;
    if (cardType === 3) return svt.quickBuff ?? 0;
    return 0;
  };

  const computeCardDamageAtRoll = (
    svt: AnalyticalServantProfile,
    card: (typeof pool)[number],
    pos: 0 | 1 | 2,
    firstCardType: number,
    chainKind: ChainKind,
    critical: boolean,
    roll: number,
    ocStep: number,
    dynamicMod?: {
      atkBonus?: number;
      cardPowerBonus?: number;
      critDamageBonus?: number;
      npDamageBonus?: number;
      powerModBonus?: number;
    },
  ): number => {
    const isNp = card.card === 'np';
    const classCorr = svt.classAttackCorrection ?? 1.0;
    const classAdv = svt.classAdvantage ?? 1.0;
    const attrAdv = svt.attributeAdvantage ?? 1.0;
    const atkBuff = Math.max(-1, (svt.attackBuff ?? 0) + (dynamicMod?.atkBonus ?? 0));
    const cardBuff = Math.max(-1, getColorBuff(svt, card.cardType) + (dynamicMod?.cardPowerBonus ?? 0));
    const powerMod = (svt.powerModBuff ?? 0) + (card.cardPowerModBuff ?? 0) + (dynamicMod?.powerModBonus ?? 0);
    const critDmgBuff = critical
      ? (svt.critDamageBuff ?? 0) + (card.cardCritDamageBuff ?? 0) + (dynamicMod?.critDamageBonus ?? 0)
      : 0;
    const npDmgBuff = isNp ? (svt.npDamageBuff ?? 0) + (dynamicMod?.npDamageBonus ?? 0) : 0;
    const damagePlus = svt.damagePlus ?? 0;

    const cardCorrection = isNp
      ? (CARD_POSITION_CORRECTION[card.cardType]?.[0] ?? 1.0)
      : (CARD_POSITION_CORRECTION[card.cardType]?.[pos] ?? 1.0);

    const hasBusterFirst = !isNp && (firstCardType === 2 || chainKind === 'mighty_chain');
    const firstCardBonus = hasBusterFirst ? 0.5 : 0;
    const critMod = !isNp && critical ? 2.0 : 1.0;
    const busterChainBonus =
      !isNp && card.cardType === 2 && chainKind === 'buster_chain' ? 0.2 * svt.atk : 0;

    const damageRate = isNp ? (svt.npMultiplier ?? (card.cardType === 2 ? 6.0 : card.cardType === 1 ? 9.0 : 12.0)) : 1.0;
    const ocExtra = isNp && ocStep > 1 ? (ocStep - 1) * (svt.npOverchargeBonusPerStep ?? 0) : 0;
    const npSpecRate = isNp ? Math.max(0.001, (svt.npSpecialAttackRate ?? 1.0) + ocExtra) : 1.0;

    const total =
      svt.atk *
        damageRate *
        (firstCardBonus + cardCorrection * Math.max(0, 1 + cardBuff)) *
        classCorr *
        classAdv *
        attrAdv *
        roll *
        FGO_ATTACK_RATE *
        Math.max(0, 1 + atkBuff) *
        critMod *
        Math.max(0.001, 1 + powerMod + critDmgBuff + npDmgBuff) *
        npSpecRate +
      damagePlus +
      busterChainBonus;

    return Math.max(0, Math.floor(total));
  };

  const computeExtraDamageAtRoll = (
    svt: AnalyticalServantProfile,
    firstCardType: number,
    chainKind: ChainKind,
    extraMultiplier: 2 | 3.5,
    roll: number,
    dynamicMod?: {
      atkBonus?: number;
      extraPowerBonus?: number;
      powerModBonus?: number;
    },
  ): number => {
    const classCorr = svt.classAttackCorrection ?? 1.0;
    const classAdv = svt.classAdvantage ?? 1.0;
    const attrAdv = svt.attributeAdvantage ?? 1.0;
    const atkBuff = Math.max(-1, (svt.attackBuff ?? 0) + (dynamicMod?.atkBonus ?? 0));
    const extraBuff = Math.max(-1, (svt.extraBuff ?? 0) + (dynamicMod?.extraPowerBonus ?? 0));
    const powerMod = (svt.powerModBuff ?? 0) + (dynamicMod?.powerModBonus ?? 0);
    const damagePlus = svt.damagePlus ?? 0;

    // Chaldea battle_utils.dart: Extra card inherits Buster First / Mighty Chain +0.5!
    const firstCardBonus = firstCardType === 2 || chainKind === 'mighty_chain' ? 0.5 : 0;
    const total =
      svt.atk *
        (firstCardBonus + 1.0 * Math.max(0, 1 + extraBuff)) *
        classCorr *
        classAdv *
        attrAdv *
        roll *
        FGO_ATTACK_RATE *
        Math.max(0, 1 + atkBuff) *
        extraMultiplier *
        Math.max(0.001, 1 + powerMod) +
      damagePlus;
    return Math.max(0, Math.floor(total));
  };

  const grandEnabled = params.grandBattle ?? params.servants.some((s) => Boolean(s.grandClass));

  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      if (j === i) continue;
      for (let k = 0; k < m; k++) {
        if (k === i || k === j) continue;

        const seq = [pool[i], pool[j], pool[k]];
        const npCount = seq.filter((c) => c.card === 'np').length;
        if (npCount < minNpCount) continue;
        totalPermutations += 1;

        const { chainKind, isBraveChain, extraMultiplier } = classifyThreeCardChain(seq);
        const firstCardType = seq[0].cardType;
        const hasQuickFirst = firstCardType === 3 || chainKind === 'mighty_chain';
        const hasArtsFirst = firstCardType === 1 || chainKind === 'mighty_chain';

        const critProbs = seq.map((c) => {
          if (c.card === 'np') return 0;
          if (critMode === 'none') return 0;
          if (critMode === 'all_crit') return 1;
          const boosted = Math.min(100, Math.max(0, c.critRate + (hasQuickFirst ? 20 : 0)));
          if (critMode === 'guaranteed_only') return boosted >= 100 ? 1 : 0;
          return boosted / 100;
        });

        const symKey = seq
          .map(
            (c, pos) =>
              `${c.actor}:${c.card === 'np' ? 'np' : 'f'}:${c.cardType}:${Math.round(critProbs[pos] * 100)}:${c.cardCritDamageBuff ?? 0}:${c.cardPowerModBuff ?? 0}:${c.commandCodeId ?? ''}`,
          )
          .join('|');
        if (seenKeys.has(symKey)) continue;
        seenKeys.add(symKey);
        evaluatedPermutations += 1;

        // Per-sequence dynamic state for Grand Class Score chain & per-attack stacking mechanics:
        // - Grand Saber (5009000 魔力放出（剣）): on Brave Chain, before EACH attack grants +50% Q/A/B (1x) & +100% EX (1x);
        //   stacks accumulate across attacks until a card of that color consumes all stacks of its color!
        // - Grand Rider (5091000 駿馬、戦場を駆る): on Brave Chain, before each attack grants +30% Q/A/B (2x each); NP activates 境域掌握.
        // - Grand Berserker (5025000 曇らせ侍る): after each attack, target gains 標的破壊 (-20% DEF, max 5 stacks).
        // - Grand Lancer (5048000 一刺にて城を穿つ): NP activation grants +50% powerMod (5x) to NP and subsequent attacks.
        // - Grand Archer (5122000 鷲の目): Mighty Chain grants Sure Hit (3x) + 2 arrows; each card consumes 1 arrow.
        // - Grand Assassin (5102000..5105000): Q/A/B Chain +240%/+160%/+80% crit card power; Mighty +100% crit damage.
        // - Grand Caster (5132000..5135000): Q/A/B Chain +20% NP dmg & -30% enemy color resist; Mighty +20% party ATK.
        // - Grand EX1/EX2: color chain & Mighty Chain bonuses.
        const saberStacks: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
        const riderStacks: Record<number, Array<{ value: number; remaining: number }>> = { 1: [], 2: [], 3: [] };
        let riderDomainActive = false;
        let berserkerTargetBreakStacks = 0;
        let lancerPierceRemaining = 0;
        let archerArrows = 0;
        let archerSureHit = 0;

        // Party-wide chain-confirm bonuses triggered when confirming the 3-card chain
        let partyAtkChainBonus = 0;
        let partyCardPowerChainBonus: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
        let partyCritChainBonus = 0;

        if (grandEnabled) {
          const participants = new Set(seq.map((c) => c.actor));
          for (const actorId of participants) {
            const gClass = servantMap.get(actorId)?.grandClass;
            if (!gClass) continue;
            if (gClass === 'caster') {
              if (chainKind === 'mighty_chain') partyAtkChainBonus += 0.2;
              if (chainKind === 'quick_chain') partyCardPowerChainBonus[3] += 0.3; // -30% enemy Q resist
              if (chainKind === 'arts_chain') partyCardPowerChainBonus[1] += 0.3;
              if (chainKind === 'buster_chain') partyCardPowerChainBonus[2] += 0.3;
            } else if (gClass === 'extra1') {
              if (chainKind === 'quick_chain') partyCardPowerChainBonus[3] += 0.2;
              if (chainKind === 'arts_chain') partyCardPowerChainBonus[1] += 0.2;
              if (chainKind === 'buster_chain') partyCardPowerChainBonus[2] += 0.2;
            } else if (gClass === 'extra2') {
              if (chainKind === 'buster_chain') partyCritChainBonus += 0.3;
            } else if (gClass === 'archer' && chainKind === 'mighty_chain') {
              archerArrows += 2;
              archerSureHit += 3;
            }
          }
        }

        const getActorChainBonuses = (svt: AnalyticalServantProfile, cardType: number, isCrit: boolean, isNp: boolean) => {
          let atkBonus = partyAtkChainBonus;
          let cardPowerBonus = partyCardPowerChainBonus[cardType] ?? 0;
          let critDamageBonus = partyCritChainBonus;
          let npDamageBonus = 0;
          let powerModBonus = 0;

          if (!grandEnabled || !svt.grandClass) {
            return { atkBonus, cardPowerBonus, critDamageBonus, npDamageBonus, powerModBonus };
          }
          const g = svt.grandClass;
          if (g === 'saber') {
            if (chainKind === 'mighty_chain') atkBonus += 0.3;
            if (chainKind === 'buster_chain') critDamageBonus += 0.5;
          } else if (g === 'archer') {
            if (chainKind === 'quick_chain' && cardType === 3) cardPowerBonus += 0.2;
            if (chainKind === 'arts_chain' && cardType === 1) cardPowerBonus += 0.2;
            if (chainKind === 'buster_chain' && cardType === 2) cardPowerBonus += 0.2;
          } else if (g === 'lancer') {
            if (chainKind === 'mighty_chain') atkBonus += 0.2;
            if (chainKind === 'buster_chain') critDamageBonus += 0.3;
          } else if (g === 'rider') {
            if (chainKind === 'mighty_chain') atkBonus += riderDomainActive ? 0.3 : 0.2;
            if (chainKind === 'buster_chain') critDamageBonus += 0.3;
          } else if (g === 'caster') {
            if (isNp && chainKind === 'quick_chain' && cardType === 3) npDamageBonus += 0.2;
            if (isNp && chainKind === 'arts_chain' && cardType === 1) npDamageBonus += 0.2;
            if (isNp && chainKind === 'buster_chain' && cardType === 2) npDamageBonus += 0.2;
          } else if (g === 'assassin') {
            if (chainKind === 'mighty_chain') critDamageBonus += 1.0;
            if (!isNp && isCrit) {
              if (chainKind === 'quick_chain' && cardType === 3) cardPowerBonus += 2.4;
              if (chainKind === 'arts_chain' && cardType === 1) cardPowerBonus += 1.6;
              if (chainKind === 'buster_chain' && cardType === 2) cardPowerBonus += 0.8;
            }
          } else if (g === 'berserker') {
            if (chainKind === 'quick_chain' && cardType === 3) cardPowerBonus += 0.5;
            if (chainKind === 'arts_chain' && cardType === 1) cardPowerBonus += 0.5;
            if (chainKind === 'buster_chain' && cardType === 2) cardPowerBonus += 0.5;
          }
          return { atkBonus, cardPowerBonus, critDamageBonus, npDamageBonus, powerModBonus };
        };

        let lowTotal = 0;
        let avgTotal = 0;
        let highTotal = 0;
        let npGain = 0;
        let starsGain = 0;
        let ocCounter = 0;

        for (let pos = 0; pos < 3; pos++) {
          const c = seq[pos];
          const svt = servantMap.get(c.actor) ?? { actor: c.actor, atk: 10000 };
          const isNp = c.card === 'np';
          if (isNp) ocCounter += 1;
          const pCrit = critProbs[pos];
          const g = grandEnabled ? svt.grandClass : undefined;

          // Pre-attack Grand Score triggers
          if (g === 'saber' && isBraveChain) {
            // Skill 5009002: before EVERY attack in Brave Chain, +50% Q, +50% A, +50% B (each 1x), +100% EX (1x)
            saberStacks[1] += 0.5;
            saberStacks[2] += 0.5;
            saberStacks[3] += 0.5;
            saberStacks[4] += 1.0;
          }
          if (g === 'rider') {
            if (isNp) riderDomainActive = true;
            if (isBraveChain) {
              riderStacks[1].push({ value: 0.3, remaining: 2 });
              riderStacks[2].push({ value: 0.3, remaining: 2 });
              riderStacks[3].push({ value: 0.3, remaining: 2 });
            }
          }
          if (g === 'lancer' && isNp) {
            lancerPierceRemaining = 5;
          }

          let preCardPowerBonus = 0;
          let preNpDmgBonus = 0;
          let prePowerModBonus = 0;
          if (g === 'saber' && isBraveChain) {
            preCardPowerBonus += saberStacks[c.cardType] ?? 0;
          }
          if (g === 'rider' && isBraveChain) {
            for (const st of riderStacks[c.cardType] ?? []) {
              if (st.remaining > 0) preCardPowerBonus += st.value;
            }
          }
          if (g === 'lancer' && lancerPierceRemaining > 0) {
            prePowerModBonus += 0.5;
          }
          if (g === 'archer' && archerArrows > 0) {
            preCardPowerBonus += 0.2;
            if (archerSureHit > 0 && isNp) preNpDmgBonus += 0.2;
          }

          const buildDynamic = (isCrit: boolean) => {
            const base = getActorChainBonuses(svt, c.cardType, isCrit, isNp);
            return {
              atkBonus: base.atkBonus + berserkerTargetBreakStacks * 0.2,
              cardPowerBonus: base.cardPowerBonus + preCardPowerBonus,
              critDamageBonus: base.critDamageBonus,
              npDamageBonus: base.npDamageBonus + preNpDmgBonus,
              powerModBonus: base.powerModBonus + prePowerModBonus,
            };
          };

          const dynNoCrit = buildDynamic(false);
          const dynCrit = buildDynamic(true);

          const lowNoCrit = computeCardDamageAtRoll(svt, c, pos as 0 | 1 | 2, firstCardType, chainKind, false, 0.9, ocCounter, dynNoCrit);
          const lowCrit = computeCardDamageAtRoll(svt, c, pos as 0 | 1 | 2, firstCardType, chainKind, true, 0.9, ocCounter, dynCrit);
          const avgNoCrit = computeCardDamageAtRoll(svt, c, pos as 0 | 1 | 2, firstCardType, chainKind, false, 1.0, ocCounter, dynNoCrit);
          const avgCrit = computeCardDamageAtRoll(svt, c, pos as 0 | 1 | 2, firstCardType, chainKind, true, 1.0, ocCounter, dynCrit);
          const highNoCrit = computeCardDamageAtRoll(svt, c, pos as 0 | 1 | 2, firstCardType, chainKind, false, 1.1, ocCounter, dynNoCrit);
          const highCrit = computeCardDamageAtRoll(svt, c, pos as 0 | 1 | 2, firstCardType, chainKind, true, 1.1, ocCounter, dynCrit);

          lowTotal += pCrit >= 1 - 1e-9 ? lowCrit : lowNoCrit;
          avgTotal += (1 - pCrit) * avgNoCrit + pCrit * avgCrit;
          highTotal += pCrit > 0 ? highCrit : highNoCrit;

          // Post-attack Grand Score consumption & on-hit stacking
          if (g === 'saber' && isBraveChain) {
            // Attack consumes ALL 1-time stacks of its own color (leaving other colors stacked for later cards!)
            saberStacks[c.cardType] = 0;
          }
          if (g === 'rider' && isBraveChain) {
            for (const st of riderStacks[c.cardType] ?? []) {
              if (st.remaining > 0) st.remaining -= 1;
            }
          }
          if (g === 'lancer' && lancerPierceRemaining > 0) {
            lancerPierceRemaining -= 1;
          }
          if (g === 'archer' && archerArrows > 0) {
            archerArrows -= 1;
            if (archerSureHit > 0) archerSureHit -= 1;
          }
          if (g === 'berserker') {
            berserkerTargetBreakStacks = Math.min(5, berserkerTargetBreakStacks + 1);
          }

          // Approximate relative NP & star gain for tie-breaking and multi-objective ranking
          if (!isNp) {
            const baseNp = svt.baseNpGainRate ?? 1.5;
            const npMult =
              (hasArtsFirst ? 1.0 : 0) +
              (NP_GAIN_POSITION_CORRECTION[c.cardType]?.[pos] ?? 0) * Math.max(0, 1 + getColorBuff(svt, c.cardType));
            npGain += baseNp * npMult * (1 + pCrit); // crit doubles NP gain
            const starMult =
              (hasQuickFirst ? 0.2 : 0) +
              (STAR_GEN_POSITION_CORRECTION[c.cardType]?.[pos] ?? 0) * Math.max(0, 1 + getColorBuff(svt, c.cardType));
            starsGain += 3 * (starMult + 0.2 * pCrit);
          }
        }

        if (isBraveChain && extraMultiplier !== 0) {
          const svt = servantMap.get(seq[0].actor) ?? { actor: seq[0].actor, atk: 10000 };
          const g = grandEnabled ? svt.grandClass : undefined;
          let extraAtkBonus = partyAtkChainBonus + berserkerTargetBreakStacks * 0.2;
          let extraPowerBonus = 0;
          let extraPowerModBonus = 0;
          if (g === 'saber') {
            if (chainKind === 'mighty_chain') extraAtkBonus += 0.3;
            // Extra attack triggers 4th attackBeforeFunction (+100% EX) -> total +400% EX power!
            saberStacks[4] += 1.0;
            extraPowerBonus += saberStacks[4];
          } else if (g === 'lancer') {
            if (chainKind === 'mighty_chain') extraAtkBonus += 0.2;
            if (lancerPierceRemaining > 0) extraPowerModBonus += 0.5;
          } else if (g === 'rider') {
            if (chainKind === 'mighty_chain') extraAtkBonus += riderDomainActive ? 0.3 : 0.2;
          } else if (g === 'archer' && archerArrows > 0) {
            extraPowerBonus += 1.0;
          } else if (g === 'extra2' && chainKind === 'mighty_chain') {
            extraPowerBonus += 1.0;
          }

          const extraDyn = {
            atkBonus: extraAtkBonus,
            extraPowerBonus,
            powerModBonus: extraPowerModBonus,
          };
          lowTotal += computeExtraDamageAtRoll(svt, firstCardType, chainKind, extraMultiplier, 0.9, extraDyn);
          avgTotal += computeExtraDamageAtRoll(svt, firstCardType, chainKind, extraMultiplier, 1.0, extraDyn);
          highTotal += computeExtraDamageAtRoll(svt, firstCardType, chainKind, extraMultiplier, 1.1, extraDyn);
          const baseNp = svt.baseNpGainRate ?? 1.5;
          npGain += baseNp * ((hasArtsFirst ? 1.0 : 0) + 1.0);
          starsGain += 4 * ((hasQuickFirst ? 0.2 : 0) + 1.0);
        }

        if (chainKind === 'arts_chain') npGain += 20;
        if (chainKind === 'quick_chain') starsGain += 20; // 7th Anniversary Quick Chain = 20 stars

        const mappedCards = seq.map((c, pos) => ({
          actor: c.actor,
          card: c.card,
          cardType: c.cardType,
          color: c.color,
          critical: critProbs[pos] >= 1 - 1e-9,
          critRate: c.card === 'np' ? 0 : Math.round(critProbs[pos] * 100),
          actorName: c.actorName,
        }));

        entries.push({
          rank: 0,
          cards: mappedCards,
          label: formatCardOrderLabel(mappedCards),
          chainKind,
          isBraveChain,
          extraMultiplier,
          npCount,
          lowDamage: Math.round(lowTotal),
          avgDamage: Math.round(avgTotal),
          highDamage: Math.round(highTotal),
          killProbability: computeDamageRollKillRate(lowTotal, highTotal, targetHp),
          npGain: Number(npGain.toFixed(2)),
          starsGain: Number(starsGain.toFixed(2)),
          overkillHits: 0,
          ...(targetHp > 0 ? { targetKilled: lowTotal >= targetHp } : {}),
        });
      }
    }
  }

  const notes = [
    '当前采用离线 FGO 标准伤害公式（对齐 Chaldea battle_utils.dart：首卡加成、位置倍率、Buster/Mighty/Brave Extra、暴击期望与 OC）；若提供完整 BattleBundle，调用 Laplace 真核可进一步计入复杂纹章、攻击前触发 Buff 与多怪 Overkill 切目标。',
  ];

  return finalizeRankingReport({
    engine: 'analytical_formula',
    objective,
    critMode,
    targetHp,
    totalPermutations,
    evaluatedPermutations,
    entries,
    topK,
    notes,
  });
}

// ============================================================
// Battle Stage Editor One-Click Max-Damage Card Pick Synthesizer
// Works with OR without a configured quest / battle map!
// ============================================================

/** Maps FGO / Atlas numeric classId to the 9 Grand Class Score boards (10001..10009). */
export function classIdToGrandClass(classId: number | null | undefined): GrandClassScoreKind | undefined {
  if (!classId) return undefined;
  switch (classId) {
    case 1:
      return 'saber';
    case 2:
      return 'archer';
    case 3:
      return 'lancer';
    case 4:
      return 'rider';
    case 5:
      return 'caster';
    case 6:
      return 'assassin';
    case 7:
      return 'berserker';
    case 8: // Shielder
    case 9: // Ruler
    case 23: // MoonCancer
    case 28: // Pretender
    case 33: // Beast (EX I)
      return 'extra1';
    case 10: // AlterEgo
    case 11: // Avenger
    case 25: // Foreigner
    case 30:
    case 34: // Beast (EX II)
      return 'extra2';
    default:
      return undefined;
  }
}

export function classIdToAttackCorrection(classId: number | null | undefined): number {
  switch (classId) {
    case 2:
      return 0.95; // Archer
    case 3:
      return 1.05; // Lancer
    case 5:
    case 6:
      return 0.9; // Caster / Assassin
    case 7:
    case 9:
    case 11:
      return 1.1; // Berserker / Ruler / Avenger
    default:
      return 1.0;
  }
}

export interface StageFrontlineServantInput {
  slotIndex: 0 | 1 | 2;
  name?: string;
  classId?: number | null;
  /** Numeric NP card type: 1=Arts, 2=Buster, 3=Quick, 0/null=unknown. */
  npCardType?: number | null;
  /** Servant's actual 5-card deck (1=Arts, 2=Buster, 3=Quick), used to skip impossible hand combinations. */
  cards?: readonly number[] | null;
  /** True if marked as a Grand Servant in Formation. */
  isGrand?: boolean;
  /** Optional stable MemberRef to bind in generated PickCardsInstruction (defaults to `{ kind: 'frontSlot', slot: slotIndex + 1 }`). */
  memberRef?: MemberRef;
}

export interface StageLiveCardInput {
  actor: number;
  card: number;
  cardType: number;
  available: boolean;
  critRate?: number;
}

export interface BuildMaxDamageCardPickParams {
  frontline: readonly (StageFrontlineServantInput | null | undefined)[];
  /** Currently selected NP codes in FGA format ('4' | '5' | '6'), may be empty. */
  selectedNps: readonly string[];
  /** When true, forces Grand Class Score calculation even without a configured battle map or grandSvt flag. */
  forceGrandScore: boolean;
  /** Optional active live-simulation 5 dealt face cards. */
  liveCards?: readonly StageLiveCardInput[];
  /** Optional current stars (defaults to 50 for burst-damage rule synthesis). */
  starsAvailable?: number;
  /** Optional active enemy classId (when a quest map is configured); defaults to neutral 1.0 when absent. */
  classAdvantageBySlot?: readonly (number | undefined)[];
  /** Optional existing PickCardsInstruction ID / expectedNextWave to preserve. */
  instructionId?: string;
  expectedNextWave?: boolean;
}

export interface StageMaxDamageCardPickResult {
  selectedNps: string[];
  cardsBeforeNp: number;
  liveSelectedCards?: Array<{ actor: number; card: number; critical: boolean }>;
  program: PickCardsInstruction;
  grandClassApplied: GrandClassScoreKind | null;
  primaryAttackerSlot: 0 | 1 | 2;
  summaryLabel: string;
  ruleCount: number;
}

function buildServantAnalyticalProfile(
  svt: StageFrontlineServantInput | null | undefined,
  slotIndex: 0 | 1 | 2,
  forceGrandScore: boolean,
  classAdv?: number,
): AnalyticalServantProfile {
  const grandActive = Boolean(svt && (forceGrandScore || svt.isGrand));
  const grandClass = grandActive ? classIdToGrandClass(svt?.classId) : undefined;
  const npType = svt?.npCardType && svt.npCardType >= 1 && svt.npCardType <= 3 ? svt.npCardType : 2;
  const npColor = cardTypeToColor(npType);
  return {
    actor: slotIndex,
    name: svt?.name || `S${slotIndex + 1}`,
    ...(grandClass ? { grandClass } : {}),
    atk: grandClass ? 16000 : 14000,
    classAttackCorrection: classIdToAttackCorrection(svt?.classId),
    classAdvantage: classAdv ?? 1.0,
    attributeAdvantage: 1.0,
    attackBuff: 0.4,
    busterBuff: grandClass ? 0.5 : 0.2,
    artsBuff: grandClass ? 0.5 : 0.2,
    quickBuff: grandClass ? 0.5 : 0.2,
    extraBuff: grandClass ? 2.0 : 0.0,
    critDamageBuff: 0.5,
    npDamageBuff: 0.3,
    npMultiplier: npType === 2 ? 6.0 : npType === 1 ? 9.0 : 12.0,
    npColor,
  };
}

function memberRefForSlot(
  svt: StageFrontlineServantInput | null | undefined,
  slotIndex: number,
): MemberRef {
  if (svt?.memberRef) return structuredClone(svt.memberRef);
  return { kind: 'frontSlot', slot: (Math.max(0, Math.min(2, slotIndex)) + 1) as 1 | 2 | 3 };
}

function orderEntryToSlots(
  order: RankedCardOrderEntry,
  frontline: readonly (StageFrontlineServantInput | null | undefined)[],
): [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] {
  const slots = order.cards.slice(0, 3).map((c): CardSlotRequirement => {
    const member = memberRefForSlot(frontline[c.actor], c.actor);
    if (c.card === 'np') {
      return { kind: 'np', member };
    }
    return {
      kind: 'face',
      member,
      ...(c.color !== 'unknown' ? { colors: [c.color] } : {}),
    };
  });
  while (slots.length < 3) slots.push({ kind: 'auto' });
  return [slots[0], slots[1], slots[2]];
}

function slotSignature(slots: readonly CardSlotRequirement[]): string {
  return slots
    .map((s) => {
      const m =
        s.member?.kind === 'frontSlot'
          ? `f${s.member.slot}`
          : s.member?.kind === 'instance'
            ? `inst:${s.member.instanceId}`
            : s.member?.kind === 'support'
              ? 'sup'
              : 'any';
      const cols = s.colors?.join(',') ?? '*';
      return `${s.kind}:${m}:${cols}`;
    })
    .join('|');
}

function isColorComboPossibleInDeck(
  deck: readonly number[] | null | undefined,
  combo: readonly CardColor[],
): boolean {
  if (!deck || deck.length < 5) return true;
  const counts: Record<CardColor, number> = { buster: 0, arts: 0, quick: 0, unknown: 0 };
  for (const t of deck) {
    counts[cardTypeToColor(t)] += 1;
  }
  const needed: Record<CardColor, number> = { buster: 0, arts: 0, quick: 0, unknown: 0 };
  for (const c of combo) {
    needed[c] += 1;
    if (needed[c] > counts[c]) return false;
  }
  return true;
}

/**
 * One-click Battle Stage Editor helper: synthesizes the mathematically optimal 3-card order
 * (and conditional `PickCardsInstruction` rules when no live hand is active) using
 * `rankCardOrdersAnalytical`, with optional `forceGrandScore` so Grand Battles work
 * cleanly even when no quest / battle map is configured!
 */
export function buildMaxDamageCardPickForStage(
  params: BuildMaxDamageCardPickParams,
): StageMaxDamageCardPickResult {
  const { frontline, forceGrandScore } = params;
  const instructionId = params.instructionId || 'pick-auto-max-damage';
  const starsAvailable = params.starsAvailable ?? 50;

  const profiles: AnalyticalServantProfile[] = ([0, 1, 2] as const).map((idx) =>
    buildServantAnalyticalProfile(frontline[idx], idx, forceGrandScore, params.classAdvantageBySlot?.[idx]),
  );

  const selectedNpSlots = [...new Set(params.selectedNps)]
    .map((code) => '456'.indexOf(code))
    .filter((idx): idx is 0 | 1 | 2 => idx >= 0 && idx <= 2);

  // Pick primary attacker: first selected NP, else first Grand frontline servant, else first populated frontline slot
  const primaryAttackerSlot: 0 | 1 | 2 =
    selectedNpSlots[0] ??
    (frontline.find((s) => s?.isGrand)?.slotIndex ??
      frontline.find((s) => s != null)?.slotIndex ??
      0);
  const grandClassApplied = profiles[primaryAttackerSlot]?.grandClass ?? null;
  const grandBattle = forceGrandScore || profiles.some((p) => Boolean(p.grandClass));

  // Mode 1: Live simulation hand is available — rank the exact 5 dealt face cards + selected NPs!
  const availableLiveFaces = (params.liveCards ?? []).filter((c) => c.available);
  if (availableLiveFaces.length + selectedNpSlots.length >= 3 && availableLiveFaces.length > 0) {
    const cards: AnalyticalCardInput[] = [
      ...availableLiveFaces.map((c) => ({
        actor: c.actor,
        card: c.card,
        color: cardTypeToColor(c.cardType),
        critRate: c.critRate ?? (starsAvailable >= 50 ? 100 : 0),
      })),
      ...selectedNpSlots.map((slotIdx) => ({
        actor: slotIdx,
        card: 'np' as const,
        color: profiles[slotIdx].npColor ?? 'buster',
      })),
    ];

    const report = rankCardOrdersAnalytical({
      servants: profiles,
      cards,
      starsAvailable,
      grandBattle,
      objective: 'max_min_damage',
      critMode: starsAvailable >= 50 ? 'guaranteed_only' : 'expected_crit',
      minNpCount: Math.min(3, selectedNpSlots.length),
      topK: 1,
    });
    const best = report.topOrders[0];
    if (best) {
      const nextNps = best.cards
        .filter((c) => c.card === 'np')
        .map((c) => String(4 + c.actor));
      const firstNpIdx = best.cards.findIndex((c) => c.card === 'np');
      const cardsBeforeNp = firstNpIdx >= 0 ? firstNpIdx : 0;
      const liveSelectedCards = best.cards
        .filter((c): c is typeof c & { card: number } => typeof c.card === 'number')
        .map((c) => ({ actor: c.actor, card: c.card, critical: c.critical }));

      const program: PickCardsInstruction = {
        id: instructionId,
        type: 'pickCards',
        rules: [],
        defaultPick: {
          kind: 'pick',
          pick: {
            slots: orderEntryToSlots(best, frontline),
            chainGoal: best.isBraveChain ? 'brave_chain' : best.chainKind === 'mighty_chain' ? 'mighty_chain' : 'none',
          },
        },
        ...(params.expectedNextWave !== undefined ? { expectedNextWave: params.expectedNextWave } : {}),
      };
      return {
        selectedNps: nextNps,
        cardsBeforeNp,
        liveSelectedCards,
        program,
        grandClassApplied,
        primaryAttackerSlot,
        summaryLabel: best.label,
        ruleCount: 0,
      };
    }
  }

  // Mode 2: Offline authoring (no battle map / no live hand)
  // Case 2A: 3 NPs selected -> rank all 6 NP permutations
  if (selectedNpSlots.length >= 3) {
    const npCards: AnalyticalCardInput[] = selectedNpSlots.slice(0, 3).map((slotIdx) => ({
      actor: slotIdx,
      card: 'np' as const,
      color: profiles[slotIdx].npColor ?? 'buster',
    }));
    const report = rankCardOrdersAnalytical({
      servants: profiles,
      cards: npCards,
      starsAvailable,
      grandBattle,
      objective: 'max_min_damage',
      critMode: 'guaranteed_only',
      minNpCount: 3,
      topK: 1,
    });
    const best = report.topOrders[0];
    const nextNps = best
      ? best.cards.map((c) => String(4 + c.actor))
      : selectedNpSlots.slice(0, 3).map((s) => String(4 + s));
    const slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] = best
      ? orderEntryToSlots(best, frontline)
      : [
          { kind: 'np', member: memberRefForSlot(frontline[selectedNpSlots[0]], selectedNpSlots[0]) },
          { kind: 'np', member: memberRefForSlot(frontline[selectedNpSlots[1]], selectedNpSlots[1]) },
          { kind: 'np', member: memberRefForSlot(frontline[selectedNpSlots[2]], selectedNpSlots[2]) },
        ];
    return {
      selectedNps: nextNps,
      cardsBeforeNp: 0,
      program: {
        id: instructionId,
        type: 'pickCards',
        rules: [],
        defaultPick: { kind: 'pick', pick: { slots, chainGoal: 'none' } },
        ...(params.expectedNextWave !== undefined ? { expectedNextWave: params.expectedNextWave } : {}),
      },
      grandClassApplied,
      primaryAttackerSlot,
      summaryLabel: best?.label ?? nextNps.join(' → '),
      ruleCount: 0,
    };
  }

  // Case 2B: 2 NPs selected -> rank 2 NPs + each face color of primary attacker
  if (selectedNpSlots.length === 2) {
    const faceColors: CardColor[] = ['buster', 'arts', 'quick'];
    const scored: Array<{ order: RankedCardOrderEntry; slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] }> = [];
    const seen = new Set<string>();
    for (const color of faceColors) {
      const report = rankCardOrdersAnalytical({
        servants: profiles,
        cards: [
          { actor: selectedNpSlots[0], card: 'np', color: profiles[selectedNpSlots[0]].npColor ?? 'buster' },
          { actor: selectedNpSlots[1], card: 'np', color: profiles[selectedNpSlots[1]].npColor ?? 'buster' },
          { actor: primaryAttackerSlot, card: 0, color, critRate: 100 },
        ],
        starsAvailable,
        grandBattle,
        objective: 'max_min_damage',
        critMode: 'guaranteed_only',
        minNpCount: 2,
        topK: 1,
      });
      const best = report.topOrders[0];
      if (!best) continue;
      const slots = orderEntryToSlots(best, frontline);
      const sig = slotSignature(slots);
      if (seen.has(sig)) continue;
      seen.add(sig);
      scored.push({ order: best, slots });
    }
    scored.sort((a, b) => b.order.lowDamage - a.order.lowDamage);
    const top1 = scored[0];
    const nextNps = top1
      ? top1.order.cards.filter((c) => c.card === 'np').map((c) => String(4 + c.actor))
      : selectedNpSlots.map((s) => String(4 + s));
    const firstNpPos = top1 ? top1.order.cards.findIndex((c) => c.card === 'np') : 0;
    const rules: CardPickRule[] = scored.map((item, idx) => ({
      id: `${instructionId}-r${idx + 1}`,
      label: item.order.label,
      onUnmatched: 'fallthrough',
      pick: {
        slots: item.slots,
        chainGoal: item.order.chainKind === 'mighty_chain' ? 'mighty_chain' : 'none',
      },
    }));
    const defaultSlots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] =
      firstNpPos === 1
        ? [
            { kind: 'auto' },
            { kind: 'np', member: memberRefForSlot(frontline[Number(nextNps[0]) - 4], Number(nextNps[0]) - 4) },
            { kind: 'np', member: memberRefForSlot(frontline[Number(nextNps[1]) - 4], Number(nextNps[1]) - 4) },
          ]
        : [
            { kind: 'np', member: memberRefForSlot(frontline[Number(nextNps[0]) - 4], Number(nextNps[0]) - 4) },
            { kind: 'np', member: memberRefForSlot(frontline[Number(nextNps[1]) - 4], Number(nextNps[1]) - 4) },
            { kind: 'auto' },
          ];
    return {
      selectedNps: nextNps,
      cardsBeforeNp: Math.max(0, firstNpPos),
      program: {
        id: instructionId,
        type: 'pickCards',
        rules,
        defaultPick: { kind: 'pick', pick: { slots: defaultSlots, chainGoal: 'none' } },
        ...(params.expectedNextWave !== undefined ? { expectedNextWave: params.expectedNextWave } : {}),
      },
      grandClassApplied,
      primaryAttackerSlot,
      summaryLabel: top1?.order.label ?? nextNps.join(' → '),
      ruleCount: rules.length,
    };
  }

  // Case 2C: 1 NP selected (flagship burst / Grand Duel case!) -> rank ALL 6 canonical 2-face-card pairs + NP
  if (selectedNpSlots.length === 1) {
    const attackerSlot = selectedNpSlots[0];
    const attackerProfile = profiles[attackerSlot];
    const npColor = attackerProfile.npColor ?? 'buster';
    const canonicalPairs: ReadonlyArray<readonly [CardColor, CardColor]> = (
      [
        ['buster', 'arts'],
        ['buster', 'buster'],
        ['arts', 'arts'],
        ['buster', 'quick'],
        ['arts', 'quick'],
        ['quick', 'quick'],
      ] as const
    ).filter((pair) => isColorComboPossibleInDeck(frontline[attackerSlot]?.cards, pair));
    const scored: Array<{ order: RankedCardOrderEntry; slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] }> = [];
    const seen = new Set<string>();
    for (const [c1, c2] of canonicalPairs) {
      const report = rankCardOrdersAnalytical({
        servants: [attackerProfile],
        cards: [
          { actor: attackerSlot, card: 'np', color: npColor },
          { actor: attackerSlot, card: 0, color: c1, critRate: 100 },
          { actor: attackerSlot, card: 1, color: c2, critRate: 100 },
        ],
        starsAvailable,
        grandBattle,
        objective: 'max_min_damage',
        critMode: 'guaranteed_only',
        minNpCount: 1,
        topK: 1,
      });
      const best = report.topOrders[0];
      if (!best) continue;
      const slots = orderEntryToSlots(best, frontline);
      const sig = slotSignature(slots);
      if (seen.has(sig)) continue;
      seen.add(sig);
      scored.push({ order: best, slots });
    }
    scored.sort((a, b) => b.order.lowDamage - a.order.lowDamage);
    const top1 = scored[0];
    const npPos = top1 ? top1.order.cards.findIndex((c) => c.card === 'np') : 0;
    const cardsBeforeNp = Math.max(0, Math.min(2, npPos));

    const rules: CardPickRule[] = scored.map((item, idx) => ({
      id: `${instructionId}-r${idx + 1}`,
      label: item.order.label,
      onUnmatched: 'fallthrough',
      pick: {
        slots: item.slots,
        chainGoal:
          item.order.chainKind === 'mighty_chain'
            ? 'mighty_chain'
            : item.order.isBraveChain
              ? 'brave_chain'
              : 'none',
      },
    }));

    const attackerRef = memberRefForSlot(frontline[attackerSlot], attackerSlot);
    const defaultSlots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] =
      cardsBeforeNp === 2
        ? [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'np', member: attackerRef }]
        : cardsBeforeNp === 1
          ? [{ kind: 'auto' }, { kind: 'np', member: attackerRef }, { kind: 'auto' }]
          : [{ kind: 'np', member: attackerRef }, { kind: 'auto' }, { kind: 'auto' }];

    return {
      selectedNps: [String(4 + attackerSlot)],
      cardsBeforeNp,
      program: {
        id: instructionId,
        type: 'pickCards',
        rules,
        defaultPick: {
          kind: 'pick',
          pick: {
            slots: defaultSlots,
            chainGoal: 'brave_chain',
          },
        },
        ...(params.expectedNextWave !== undefined ? { expectedNextWave: params.expectedNextWave } : {}),
      },
      grandClassApplied,
      primaryAttackerSlot: attackerSlot,
      summaryLabel: top1?.order.label ?? `NP(${colorShortTag(npColor)})`,
      ruleCount: rules.length,
    };
  }

  // Case 2D: 0 NPs selected -> pure 3-face-card damage optimization for primary attacker!
  const attackerProfile = profiles[primaryAttackerSlot];
  const canonicalTriples: ReadonlyArray<readonly [CardColor, CardColor, CardColor]> = (
    [
      ['buster', 'buster', 'buster'],
      ['buster', 'arts', 'quick'],
      ['buster', 'buster', 'arts'],
      ['buster', 'buster', 'quick'],
      ['buster', 'arts', 'arts'],
      ['buster', 'quick', 'quick'],
      ['arts', 'arts', 'arts'],
      ['quick', 'quick', 'quick'],
    ] as const
  ).filter((triple) => isColorComboPossibleInDeck(frontline[primaryAttackerSlot]?.cards, triple));
  const scored: Array<{ order: RankedCardOrderEntry; slots: [CardSlotRequirement, CardSlotRequirement, CardSlotRequirement] }> = [];
  const seen = new Set<string>();
  for (const [c1, c2, c3] of canonicalTriples) {
    const report = rankCardOrdersAnalytical({
      servants: [attackerProfile],
      cards: [
        { actor: primaryAttackerSlot, card: 0, color: c1, critRate: 100 },
        { actor: primaryAttackerSlot, card: 1, color: c2, critRate: 100 },
        { actor: primaryAttackerSlot, card: 2, color: c3, critRate: 100 },
      ],
      starsAvailable,
      grandBattle,
      objective: 'max_min_damage',
      critMode: 'guaranteed_only',
      minNpCount: 0,
      topK: 1,
    });
    const best = report.topOrders[0];
    if (!best) continue;
    const slots = orderEntryToSlots(best, frontline);
    const sig = slotSignature(slots);
    if (seen.has(sig)) continue;
    seen.add(sig);
    scored.push({ order: best, slots });
  }
  scored.sort((a, b) => b.order.lowDamage - a.order.lowDamage);
  const top1 = scored[0];
  const rules: CardPickRule[] = scored.map((item, idx) => ({
    id: `${instructionId}-r${idx + 1}`,
    label: item.order.label,
    onUnmatched: 'fallthrough',
    pick: {
      slots: item.slots,
      chainGoal:
        item.order.chainKind === 'mighty_chain'
          ? 'mighty_chain'
          : item.order.chainKind === 'buster_chain' ||
              item.order.chainKind === 'arts_chain' ||
              item.order.chainKind === 'quick_chain'
            ? 'color_chain'
            : 'brave_chain',
    },
  }));
  return {
    selectedNps: [],
    cardsBeforeNp: 0,
    program: {
      id: instructionId,
      type: 'pickCards',
      rules,
      defaultPick: {
        kind: 'pick',
        pick: {
          slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }],
          chainGoal: 'brave_chain',
        },
      },
      ...(params.expectedNextWave !== undefined ? { expectedNextWave: params.expectedNextWave } : {}),
    },
    grandClassApplied,
    primaryAttackerSlot,
    summaryLabel: top1?.order.label ?? 'B → B → B',
    ruleCount: rules.length,
  };
}

/**
 * Runtime Auto-Max-Damage card picker executed inside `evaluateConditionalTurn` when a
 * `PickCardsInstruction` hits `defaultPick: { kind: 'auto_max_damage', ... }`.
 *
 * Evaluates all legal 3-card permutations `P(M, 3)` on the ACTUAL observed dealt hand + usable NPs,
 * honoring battle-level `forceGrandScore` (and per-member `servantMeta` classId/npColor/isGrand),
 * card crit rates, and observed class effectiveness (`effective` / `resist`)!
 */
export function solveAutoMaxDamageFromObservation(params: {
  obs: BattleObservationSnapshot;
  forceGrandScore: boolean;
  servantMeta?: Record<string, ServantCombatMeta>;
  /** Optional explicit frontline slots (0..2) whose NPs should be fired; when empty/omitted, auto-uses usable NPs. */
  explicitNpFrontSlots?: readonly number[];
  objective?: 'max_min_damage' | 'max_avg_damage';
}): CardPickResult & { summaryLabel?: string; grandClassApplied?: GrandClassScoreKind | null } {
  const { obs, forceGrandScore, servantMeta } = params;
  const objective = params.objective ?? 'max_min_damage';
  const rawCards = obs.cards;
  if (!rawCards || rawCards.length === 0) {
    return { ok: false, picks: [], reason: 'auto_max_damage_missing_hand_cards' };
  }

  const usableFaceCards = rawCards.filter((c) => c.usable !== false);
  const frontline = obs.roster.frontline;

  const frontSlotByInstanceId = new Map<string, 0 | 1 | 2>();
  for (let i = 0; i < 3; i++) {
    const m = frontline[i];
    if (m) frontSlotByInstanceId.set(m.instanceId, i as 0 | 1 | 2);
  }

  // Determine which frontline actors have usable NPs to include
  const usableNpSlots: (0 | 1 | 2)[] = [];
  if (params.explicitNpFrontSlots && params.explicitNpFrontSlots.length > 0) {
    for (const slotIdx of params.explicitNpFrontSlots) {
      if (slotIdx < 0 || slotIdx > 2) continue;
      const m = frontline[slotIdx];
      if (!m) continue;
      if (obs.npUsable[m.instanceId] === false) continue;
      if (!usableNpSlots.includes(slotIdx as 0 | 1 | 2)) {
        usableNpSlots.push(slotIdx as 0 | 1 | 2);
      }
    }
  } else {
    for (let i = 0; i < 3; i++) {
      const m = frontline[i];
      if (m && obs.npUsable[m.instanceId] === true) {
        usableNpSlots.push(i as 0 | 1 | 2);
      }
    }
  }

  if (usableFaceCards.length + usableNpSlots.length < 3) {
    return { ok: false, picks: [], reason: 'auto_max_damage_insufficient_usable_cards' };
  }

  // Build per-frontline analytical servant profiles from servantMeta + observed effectiveness
  const profiles: AnalyticalServantProfile[] = ([0, 1, 2] as const).map((slotIdx) => {
    const m = frontline[slotIdx];
    const meta = m ? servantMeta?.[m.instanceId] : undefined;
    const actorCards = usableFaceCards.filter((c) => c.ownerInstanceId && frontSlotByInstanceId.get(c.ownerInstanceId) === slotIdx);
    const hasEffective = actorCards.some((c) => c.effective === true);
    const hasResist = actorCards.some((c) => c.resist === true);
    const classAdv = hasEffective ? 2.0 : hasResist ? 0.5 : 1.0;

    const grandActive = Boolean(forceGrandScore || meta?.isGrand);
    const grandClass = grandActive ? classIdToGrandClass(meta?.classId) : undefined;
    const npColor: CardColor = meta?.npColor && meta.npColor !== 'unknown' ? meta.npColor : 'buster';
    const npType = colorToCardType(npColor) || 2;
    return {
      actor: slotIdx,
      name: m?.instanceId ?? `S${slotIdx + 1}`,
      ...(grandClass ? { grandClass } : {}),
      atk: grandClass ? 16000 : 14000,
      classAttackCorrection: classIdToAttackCorrection(meta?.classId),
      classAdvantage: classAdv,
      attributeAdvantage: 1.0,
      attackBuff: 0.4,
      busterBuff: grandClass ? 0.5 : 0.2,
      artsBuff: grandClass ? 0.5 : 0.2,
      quickBuff: grandClass ? 0.5 : 0.2,
      extraBuff: grandClass ? 2.0 : 0.0,
      critDamageBuff: 0.5,
      npDamageBuff: 0.3,
      npMultiplier: npType === 2 ? 6.0 : npType === 1 ? 9.0 : 12.0,
      npColor,
    };
  });

  // Map observed face cards (keeping exact screen position `card: pos`) + usable NPs
  const faceByPosition = new Map<number, ObservedCard>();
  const cardInputs: AnalyticalCardInput[] = [];
  let anyObservedCrit = false;
  let allCrit100 = usableFaceCards.length > 0;
  for (const fc of usableFaceCards) {
    faceByPosition.set(fc.position, fc);
    const actor = fc.ownerInstanceId ? (frontSlotByInstanceId.get(fc.ownerInstanceId) ?? 0) : 0;
    const critRate = typeof fc.critRate === 'number' && Number.isFinite(fc.critRate) ? fc.critRate : 0;
    if (critRate > 0) anyObservedCrit = true;
    if (critRate < 100) allCrit100 = false;
    cardInputs.push({
      actor,
      card: fc.position,
      color: fc.color !== 'unknown' ? fc.color : 'buster',
      critRate,
    });
  }
  for (const npSlot of usableNpSlots) {
    cardInputs.push({
      actor: npSlot,
      card: 'np',
      color: profiles[npSlot].npColor ?? 'buster',
    });
  }

  const grandBattle = forceGrandScore || profiles.some((p) => Boolean(p.grandClass));
  const critMode: CardOrderCritMode = !anyObservedCrit
    ? 'none'
    : objective === 'max_avg_damage'
      ? 'expected_crit'
      : allCrit100
        ? 'guaranteed_only'
        : 'expected_crit';

  const report = rankCardOrdersAnalytical({
    servants: profiles,
    cards: cardInputs,
    starsAvailable: allCrit100 ? 50 : undefined,
    grandBattle,
    objective,
    critMode,
    minNpCount: Math.min(3, usableNpSlots.length),
    topK: 1,
  });

  const best = report.topOrders[0];
  if (!best) {
    return { ok: false, picks: [], reason: 'auto_max_damage_no_valid_permutation' };
  }

  const picks: PickedCardChoice[] = [];
  for (const chosen of best.cards) {
    if (chosen.card === 'np') {
      const m = frontline[chosen.actor];
      if (!m) return { ok: false, picks: [], reason: 'auto_max_damage_missing_np_member' };
      picks.push({ kind: 'np', frontSlot: chosen.actor, member: m });
    } else {
      const fc = faceByPosition.get(chosen.card);
      if (!fc) return { ok: false, picks: [], reason: 'auto_max_damage_missing_face_card' };
      picks.push({ kind: 'face', position: fc.position, card: fc });
    }
  }

  const primaryGrand =
    (usableNpSlots[0] !== undefined ? profiles[usableNpSlots[0]]?.grandClass : null) ??
    profiles.find((p) => p.grandClass)?.grandClass ??
    null;

  return {
    ok: picks.length === 3,
    picks,
    summaryLabel: best.label,
    grandClassApplied: primaryGrand,
  };
}
