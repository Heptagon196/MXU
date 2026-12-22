import { buildFormationRoster, type RosterSnapshot } from './actionRoster';
import {
  evaluateConditionalTurn,
  type BattleObservationSnapshot,
  type CardColor,
  type ConditionalBattlePlan,
  type ObservedCard,
} from './conditionalBattle';
import type { Formation } from './formation';
import type { PartyEditorConfig } from './partyEditorConfig';

/** Standard 5-card deck fallback when catalog card colors are unavailable. */
export const DEFAULT_FIVE_CARD_DECK: readonly CardColor[] = [
  'quick',
  'arts',
  'arts',
  'buster',
  'buster',
];

/**
 * How Order Change maps the swapped-in servant's card colors for the k cards held by the swapped-out slot:
 * - `'index_map'` (default): 1-to-1 card index `0..4` (`Q -> A -> B` order, matching `mstSvt.cards` and AppMedia §13).
 * - `'uniform_subset'`: equal-weight average over all C(5, k) subsets of the incoming servant's 5-card deck
 *   (alternative sensitivity bound until backlog `MECH-1` verifies client bytecode / real-device samples).
 */
export type OrderChangeColorMode = 'index_map' | 'uniform_subset';

/** Converts Chaldea/Atlas numeric card types (1=Arts, 2=Buster, 3=Quick) to 5-card CardColor deck. */
export function catalogCardsToDeck(cards?: readonly number[] | null): CardColor[] {
  if (!cards || cards.length < 5) {
    return [...DEFAULT_FIVE_CARD_DECK];
  }
  return cards.slice(0, 5).map((c) => {
    if (c === 1) return 'arts';
    if (c === 2) return 'buster';
    if (c === 3) return 'quick';
    return 'unknown';
  });
}

/**
 * FGO NP 100% rounding rule:
 * Hidden decimals strictly above 99.0% (e.g. 99.1% / 9901 in 10000-scale) round up to 100%.
 * Exact 99.0% stays at 99%. Does NOT apply to 200% or 300% overcharge thresholds.
 */
export function isNpReadyWithFgoRounding(npPercent: number): boolean {
  if (!Number.isFinite(npPercent)) return false;
  return npPercent > 99.0;
}

/**
 * Returns remaining NP deficit to reach a usable 100% NP gauge under FGO's >99.0% rounding rule.
 */
export function computeNpDeficitWithFgoRounding(npPercent: number): number {
  if (isNpReadyWithFgoRounding(npPercent)) return 0;
  return Math.max(0, 100 - npPercent);
}

/**
 * Computes exact kill probability under FGO's uniform `[0.9, 1.1)` damage roll.
 * Given `lowDamage` (0.9x) and `highDamage` (1.1x) vs `targetHp`:
 * - `lowDamage >= targetHp` -> 1.0 (guaranteed kill)
 * - `highDamage <= targetHp` -> 0.0 (impossible without crit/face follow-up)
 * - otherwise `(highDamage - targetHp) / (highDamage - lowDamage)`.
 */
export function computeDamageRollKillRate(
  lowDamage: number,
  highDamage: number,
  targetHp: number,
): number {
  if (targetHp <= 0) return 1;
  if (lowDamage >= targetHp) return 1;
  if (highDamage <= targetHp || highDamage <= lowDamage) return 0;
  return Math.max(0, Math.min(1, (highDamage - targetHp) / (highDamage - lowDamage)));
}

/**
 * Approximates high damage (1.1x roll) from low damage (0.9x roll) when only lowDamage is available.
 */
export function estimateHighFromLowDamage(lowDamage: number): number {
  return lowDamage > 0 ? Math.round((lowDamage * 1.1) / 0.9) : 0;
}

/**
 * FGO Critical Star threshold: at >= 50 stars, all 5 command cards have guaranteed 100% crit rate.
 */
export const GUARANTEED_CRIT_STAR_THRESHOLD = 50;

/**
 * FGO hidden per-turn card-level random star weight bonuses distributed across the 5 dealt cards:
 * 1 card gets +50 ("large"), 2 cards get +20 ("small"), 2 cards get +0 ("none").
 */
export const CARD_STAR_WEIGHT_BONUSES: readonly [number, number, number, number, number] = [
  50, 20, 20, 0, 0,
];

export function isCritGuaranteed(starsAvailable: number | null | undefined): boolean {
  return (
    typeof starsAvailable === 'number' &&
    Number.isFinite(starsAvailable) &&
    starsAvailable >= GUARANTEED_CRIT_STAR_THRESHOLD
  );
}

/** Precomputed 30 distinct permutations of [50, 20, 20, 0, 0]. */
const STAR_BONUS_PERMUTATIONS: readonly (readonly number[])[] = (() => {
  const perms: number[][] = [];
  for (let big = 0; big < 5; big++) {
    for (let s1 = 0; s1 < 5; s1++) {
      if (s1 === big) continue;
      for (let s2 = s1 + 1; s2 < 5; s2++) {
        if (s2 === big) continue;
        const arr = [0, 0, 0, 0, 0];
        arr[big] = 50;
        arr[s1] = 20;
        arr[s2] = 20;
        perms.push(arr);
      }
    }
  }
  return perms;
})();

/**
 * Estimates expected crit probability (0..1) for each of the 5 dealt cards given:
 * - `effectiveServantWeights`: length-5 array of each card's owner star weight (class base * (1 + starGatherMod))
 * - `starsAvailable`: current crit stars on field
 * - `fixedCardBonuses`: optional fixed per-card `[+50/+20/+0]` bonuses (e.g. after Order Change, where
 *   existing card bonus slots stay in place while the swapped slot's servant star weight changes).
 *   When omitted, averages over all 30 distinct permutations of `[50, 20, 20, 0, 0]`.
 */
export function estimateCardCritRates(params: {
  effectiveServantWeights: readonly number[];
  starsAvailable: number;
  fixedCardBonuses?: readonly number[];
}): number[] {
  const { effectiveServantWeights, starsAvailable, fixedCardBonuses } = params;
  const count = effectiveServantWeights.length;
  if (count === 0) return [];
  if (starsAvailable >= count * 10) {
    return Array.from({ length: count }, () => 1);
  }
  if (starsAvailable <= 0) {
    return Array.from({ length: count }, () => 0);
  }

  const distributeWithCap = (weights: readonly number[]): number[] => {
    const allocated = Array.from({ length: count }, () => 0);
    const active = Array.from({ length: count }, (_, i) => i);
    let remainingStars = Math.min(starsAvailable, count * 10);

    for (let iter = 0; iter < count && remainingStars > 1e-9 && active.length > 0; iter++) {
      let totalWeight = 0;
      for (const idx of active) {
        totalWeight += Math.max(0, weights[idx]);
      }
      const nextActive: number[] = [];
      let overflow = 0;
      for (const idx of active) {
        const share =
          totalWeight > 0
            ? (remainingStars * Math.max(0, weights[idx])) / totalWeight
            : remainingStars / active.length;
        const capRoom = 10 - allocated[idx];
        if (share >= capRoom - 1e-9) {
          allocated[idx] = 10;
          overflow += Math.max(0, share - capRoom);
        } else {
          allocated[idx] += share;
          nextActive.push(idx);
        }
      }
      remainingStars = overflow;
      active.length = 0;
      active.push(...nextActive);
    }
    return allocated.map((stars) => Math.max(0, Math.min(1, stars / 10)));
  };

  if (fixedCardBonuses && fixedCardBonuses.length === count) {
    const weights = effectiveServantWeights.map((w, i) => Math.max(0, w + (fixedCardBonuses[i] ?? 0)));
    return distributeWithCap(weights);
  }

  if (count !== 5) {
    return distributeWithCap(effectiveServantWeights);
  }

  const sums = [0, 0, 0, 0, 0];
  for (const perm of STAR_BONUS_PERMUTATIONS) {
    const weights = effectiveServantWeights.map((w, i) => Math.max(0, w + perm[i]));
    const rates = distributeWithCap(weights);
    for (let i = 0; i < 5; i++) {
      sums[i] += rates[i];
    }
  }
  return sums.map((s) => s / STAR_BONUS_PERMUTATIONS.length);
}

export interface DeckCardSlot {
  /** Frontline slot index (0..2) that owns this deck slot across Order Changes. */
  frontlineSlot: number;
  ownerInstanceId: string;
  deckIndex: number; // 0..4 inside that servant's 5-card deck (Q -> A -> B)
  color: CardColor;
}

/**
 * Multi-turn FGO command-card deck state machine:
 * - Tracks the 15-card (3 frontline) / 10-card (2 frontline) / 5-card (1 frontline) cycle across waves & turns.
 * - Wave transitions do NOT reset `remainingSlots`.
 * - Order Change preserves `remainingSlots` & slot card counts, updates owner/colors, and forcibly breaks `lockedHand`.
 * - Command Shuffle & frontline retreat/death/Miss Crane NP clear `lockedHand` and reset `remainingSlots`.
 * - Card Banish (`donotSelectCommandcard`, e.g. Ciel S3 / Ruler Artoria S2) overwrites prior banish,
 *   excludes banished servants from the draw pool, and forces a deck refill next turn.
 */
export interface FgoDeckState {
  remainingSlots: DeckCardSlot[];
  /** 1-based turn inside the current deck cycle (1..3 for 3 frontline, 1..2 for 2 frontline). */
  turnInCycle: number;
  /** Active Summer BB (`fixCommandcard`) hand lock, if any. Broken by Order Change / shuffle / retreat. */
  lockedHand: {
    cards: ObservedCard[];
    deckIndices: number[];
    remainingTurns: number;
  } | null;
  /** Currently banished frontline servant instanceIds (`donotSelectCommandcard`). */
  banishedInstanceIds: string[];
  /** True when card banish or special effect forces a full refill on the next turn. */
  forceRefillNextTurn: boolean;
}

function buildFreshDeckSlots(
  roster: RosterSnapshot,
  servantDecks: Record<string, readonly CardColor[]>,
  banishedInstanceIds: readonly string[] = [],
): DeckCardSlot[] {
  const banished = new Set(banishedInstanceIds);
  const slots: DeckCardSlot[] = [];
  for (let frontlineSlot = 0; frontlineSlot < roster.frontline.length; frontlineSlot++) {
    const member = roster.frontline[frontlineSlot];
    if (!member || banished.has(member.instanceId)) continue;
    const deck = servantDecks[member.instanceId] ?? DEFAULT_FIVE_CARD_DECK;
    for (let cardIdx = 0; cardIdx < 5; cardIdx++) {
      slots.push({
        frontlineSlot,
        ownerInstanceId: member.instanceId,
        deckIndex: cardIdx,
        color: deck[cardIdx] ?? 'unknown',
      });
    }
  }
  return slots;
}

export function createInitialDeckState(
  roster: RosterSnapshot,
  servantDecks: Record<string, readonly CardColor[]> = {},
  banishedInstanceIds: readonly string[] = [],
): FgoDeckState {
  return {
    remainingSlots: buildFreshDeckSlots(roster, servantDecks, banishedInstanceIds),
    turnInCycle: 1,
    lockedHand: null,
    banishedInstanceIds: [...banishedInstanceIds],
    forceRefillNextTurn: banishedInstanceIds.length > 0,
  };
}

/**
 * Applies Summer BB (`fixCommandcard`) lock to the currently dealt 5 cards for `durationTurns` (default 3).
 */
export function applyCardLockToDeckState(
  state: FgoDeckState,
  cards: readonly ObservedCard[],
  deckIndices: readonly number[],
  durationTurns = 3,
): FgoDeckState {
  return {
    ...state,
    lockedHand: {
      cards: cards.map((c) => ({ ...c })),
      deckIndices: [...deckIndices],
      remainingTurns: Math.max(1, durationTurns),
    },
  };
}

/**
 * Applies FGO Order Change to a multi-turn `FgoDeckState`:
 * - Does NOT reset the remaining deck.
 * - Forcibly breaks Summer BB card lock (`fixCommandcard`).
 * - Replaces remaining un-drawn slots belonging to `swappedOutInstanceId` with `swappedInInstanceId`
 *   using `swappedInDeck[slot.deckIndex]`.
 */
export function applyOrderChangeToDeckState(
  state: FgoDeckState,
  params: {
    swappedOutInstanceId: string;
    swappedInInstanceId: string;
    swappedInDeck: readonly CardColor[];
  },
): { nextState: FgoDeckState; brokenCardLock: boolean } {
  const { swappedOutInstanceId, swappedInInstanceId, swappedInDeck } = params;
  const safeDeck = swappedInDeck.length >= 5 ? swappedInDeck : DEFAULT_FIVE_CARD_DECK;
  const brokenCardLock = state.lockedHand !== null;

  const remainingSlots = state.remainingSlots.map((slot) => {
    if (slot.ownerInstanceId !== swappedOutInstanceId) return { ...slot };
    return {
      ...slot,
      ownerInstanceId: swappedInInstanceId,
      color: safeDeck[slot.deckIndex] ?? slot.color,
    };
  });

  const banishedInstanceIds = state.banishedInstanceIds.filter((id) => id !== swappedOutInstanceId);

  return {
    brokenCardLock,
    nextState: {
      ...state,
      remainingSlots,
      lockedHand: null,
      banishedInstanceIds,
    },
  };
}

/**
 * Applies Command Shuffle (`cardReset`): breaks card lock and resets the deck to a fresh pool.
 */
export function applyCardShuffleToDeckState(
  state: FgoDeckState,
  roster: RosterSnapshot,
  servantDecks: Record<string, readonly CardColor[]> = {},
): { nextState: FgoDeckState; brokenCardLock: boolean } {
  return {
    brokenCardLock: state.lockedHand !== null,
    nextState: {
      remainingSlots: buildFreshDeckSlots(roster, servantDecks, state.banishedInstanceIds),
      turnInCycle: 1,
      lockedHand: null,
      banishedInstanceIds: [...state.banishedInstanceIds],
      forceRefillNextTurn: state.banishedInstanceIds.length > 0,
    },
  };
}

/**
 * Applies frontline death / sacrifice / self-exit (Arash, Habetrot, Chen Gong, Miss Crane NP):
 * breaks card lock and immediately resets the deck using the updated frontline roster.
 */
export function applyFrontlineRetreatToDeckState(
  state: FgoDeckState,
  updatedRoster: RosterSnapshot,
  servantDecks: Record<string, readonly CardColor[]> = {},
): { nextState: FgoDeckState; brokenCardLock: boolean } {
  const activeFrontIds = new Set(
    updatedRoster.frontline.filter((m): m is NonNullable<typeof m> => m !== null).map((m) => m.instanceId),
  );
  const survivingBanished = state.banishedInstanceIds.filter((id) => activeFrontIds.has(id));
  return {
    brokenCardLock: state.lockedHand !== null,
    nextState: {
      remainingSlots: buildFreshDeckSlots(updatedRoster, servantDecks, survivingBanished),
      turnInCycle: 1,
      lockedHand: null,
      banishedInstanceIds: survivingBanished,
      forceRefillNextTurn: survivingBanished.length > 0,
    },
  };
}

/**
 * Applies Card Banish (`donotSelectCommandcard`, e.g. Ciel S3 / Summer Artoria Ruler):
 * - Overwrites any previous banish on other servants (matching FGO/Chaldea `add_state.dart`).
 * - Excludes banished servants from the active draw pool (e.g. leaving 1 servant = guaranteed 5/5 cards).
 * - Marks `forceRefillNextTurn = true` so the deck refills on the following turn.
 */
export function applyCardBanishToDeckState(
  state: FgoDeckState,
  banishedInstanceIds: readonly string[],
  roster: RosterSnapshot,
  servantDecks: Record<string, readonly CardColor[]> = {},
): FgoDeckState {
  const nextBanished = [...new Set(banishedInstanceIds)];
  return {
    ...state,
    remainingSlots: buildFreshDeckSlots(roster, servantDecks, nextBanished),
    turnInCycle: 1,
    lockedHand: null,
    banishedInstanceIds: nextBanished,
    forceRefillNextTurn: nextBanished.length > 0,
  };
}

/**
 * Advances `FgoDeckState` after a turn finishes (persists across wave transitions!).
 * Only refills the deck when `remainingSlots` hits 0 or `forceRefillNextTurn` is set.
 */
export function advanceDeckAfterTurn(
  state: FgoDeckState,
  dealtSlots: readonly Pick<DeckCardSlot, 'ownerInstanceId' | 'deckIndex'>[],
  roster: RosterSnapshot,
  servantDecks: Record<string, readonly CardColor[]> = {},
): FgoDeckState {
  if (state.lockedHand) {
    const nextRemainingTurns = state.lockedHand.remainingTurns - 1;
    if (nextRemainingTurns > 0) {
      return {
        ...state,
        lockedHand: {
          ...state.lockedHand,
          remainingTurns: nextRemainingTurns,
        },
      };
    }
    // Lock expired; fall through to normal deck cycle.
  }

  const dealtKeys = new Set(dealtSlots.map((s) => `${s.ownerInstanceId}#${s.deckIndex}`));
  const remaining = state.remainingSlots.filter(
    (slot) => !dealtKeys.has(`${slot.ownerInstanceId}#${slot.deckIndex}`),
  );

  if (state.forceRefillNextTurn || remaining.length === 0) {
    return {
      remainingSlots: buildFreshDeckSlots(roster, servantDecks, []),
      turnInCycle: 1,
      lockedHand: null,
      banishedInstanceIds: [],
      forceRefillNextTurn: false,
    };
  }

  return {
    remainingSlots: remaining,
    turnInCycle: state.turnInCycle + 1,
    lockedHand: null,
    banishedInstanceIds: [...state.banishedInstanceIds],
    forceRefillNextTurn: false,
  };
}

/**
 * FGO Order Change card-count preservation mechanic:
 * Swapping frontline servant `swappedOutInstanceId` with backline `swappedInInstanceId`
 * refreshes the cards belonging to that frontline slot in-place WITHOUT changing how many
 * cards that slot holds this turn, mapping each dealt card's `deckIndex` (0..4) onto the
 * swapped-in servant's own 5-card deck while leaving the other 2 frontline servants' cards untouched.
 */
export function remapHandAfterOrderChange(params: {
  cards: readonly ObservedCard[];
  deckIndices?: readonly (number | undefined)[];
  /** Optional explicit incoming deck indices (length = count of swapped-out cards) for subset enumeration. */
  overrideIncomingIndices?: readonly number[];
  swappedOutInstanceId: string;
  swappedInInstanceId: string;
  swappedInDeck: readonly CardColor[];
}): ObservedCard[] {
  const {
    cards,
    deckIndices,
    overrideIncomingIndices,
    swappedOutInstanceId,
    swappedInInstanceId,
    swappedInDeck,
  } = params;
  const safeDeck = swappedInDeck.length >= 5 ? swappedInDeck : DEFAULT_FIVE_CARD_DECK;
  let swappedCardOrdinal = 0;

  return cards.map((card, pos) => {
    if (card.ownerInstanceId !== swappedOutInstanceId) {
      return { ...card };
    }
    const overrideIdx = overrideIncomingIndices?.[swappedCardOrdinal];
    const rawIdx = deckIndices?.[pos];
    const mappedIdx =
      typeof overrideIdx === 'number' && overrideIdx >= 0 && overrideIdx < safeDeck.length
        ? overrideIdx
        : typeof rawIdx === 'number' && rawIdx >= 0 && rawIdx < safeDeck.length
          ? rawIdx
          : swappedCardOrdinal % safeDeck.length;
    swappedCardOrdinal += 1;
    return {
      ...card,
      ownerInstanceId: swappedInInstanceId,
      color: safeDeck[mappedIdx] ?? card.color,
    };
  });
}

function enumerateIndexSubsets(total: number, choose: number): number[][] {
  if (choose <= 0) return [[]];
  if (choose >= total) return [Array.from({ length: total }, (_, i) => i)];
  const out: number[][] = [];
  const current: number[] = [];
  const dfs = (start: number) => {
    if (current.length === choose) {
      out.push([...current]);
      return;
    }
    for (let i = start; i <= total - (choose - current.length); i++) {
      current.push(i);
      dfs(i + 1);
      current.pop();
    }
  };
  dfs(0);
  return out;
}

export interface BranchHitStat {
  branchNodeId: string;
  branchId: string;
  count: number;
  rate: number; // 0..1
}

export interface BranchPathStat {
  /** Concatenated branch selections for this deal, e.g. "medusa-hand-branch:branch-1-nero -> medusa-pick-cards-branch:two-non-quick". */
  pathKey: string;
  branchHits: Record<string, string>;
  count: number;
  rate: number; // 0..1
  completedCount: number;
}

export interface BranchOutcomeOverride {
  /** Damage-roll kill probability (0..1) when this branch is executed. */
  killProbability?: number;
  /** Probability (0..1) that non-100% buffs/skills on this branch land. */
  buffSuccessRate?: number;
}

export interface ConditionalHandEnumerationReport {
  totalHands: number;
  completedHands: number;
  pausedHands: number;
  failedHands: number;
  /** Exact fraction of all dealt hands where the conditional plan completes cleanly. */
  handCoverageRate: number;
  /** Expected overall success rate combining hand coverage, per-branch kill rates, and buff rates. */
  overallSuccessRate: number;
  /** True because Order Change preserves slot card count & screen positions. */
  orderChangePreservedCardCount: boolean;
  /** Order Change color mapping mode used during enumeration ('index_map' vs 'uniform_subset'). */
  orderChangeColorMode: OrderChangeColorMode;
  /** Whether any evaluated branch executed an Order Change step. */
  usedOrderChange: boolean;
  /** Whether any evaluated branch executed a card shuffle (mid-turn re-deal outside static deck enumeration). */
  usedMidTurnShuffle: boolean;
  /** Size of the underlying deck pool enumerated (15 for T1 3-frontline, 10 for T2/2-frontline, 5 for T3/1-frontline/banish). */
  deckPoolSize: number;
  /** Per-branch-node hit counts and exact probabilities. */
  branchStats: BranchHitStat[];
  /** Combined multi-branch path counts and exact probabilities. */
  pathStats: BranchPathStat[];
}

export interface EvaluateConditionalSuccessParams {
  plan: ConditionalBattlePlan;
  turnIndex?: number;
  roster: RosterSnapshot;
  /** Optional multi-turn deck state (e.g. T2 10-card remaining pool, T3 5-card pool, locked hand, or banished pool). */
  deckState?: FgoDeckState;
  /** Map from member instanceId (e.g. 'slot-1'..'slot-6') to 5-card deck. Missing entries fall back to DEFAULT_FIVE_CARD_DECK. */
  servantDecks?: Record<string, readonly CardColor[]>;
  /** Optional banished servant instanceIds (`donotSelectCommandcard`, e.g. Ciel S3 / Ruler Artoria S2). */
  banishedInstanceIds?: readonly string[];
  /** Optional incapacitated servant instanceIds (Stun/Charm/etc.): cards are STILL dealt, but marked `usable: false`. */
  incapacitatedInstanceIds?: readonly string[];
  /** How Order Change determines incoming card colors (default `'index_map'`). */
  orderChangeColorMode?: OrderChangeColorMode;
  /** Initial NP readiness per instanceId. Unspecified entries default to true for backline & frontline unless overridden. */
  npUsable?: Record<string, boolean | null>;
  /** Optional available crit stars before attack. If >= 50, every observed card gets critRate = 100. */
  starsAvailable?: number | null;
  /** Optional per-branch-id outcome probability overrides (kill rate, non-100% buff rate). */
  branchOutcomes?: Record<string, BranchOutcomeOverride>;
  /** Optional base kill rate applied to completed hands without a specific branch override (default 1.0). */
  baseKillProbability?: number;
  /** Optional base buff stability rate (product of non-100% buff chances, default 1.0). */
  baseBuffSuccessRate?: number;
}

/**
 * Exhaustively enumerates all C(N, 5) normal 5-card deals from the active deck pool:
 * - T1 with 3 frontline servants: C(15, 5) = 3,003 exact deals
 * - T2 (or 2 frontline servants): C(10, 5) = 252 exact deals
 * - T3 (or 1 frontline / Ciel S3 banish to 1 servant): C(5, 5) = 1 exact deal
 * - Locked hand (Summer BB): 1 exact locked deal
 *
 * Models FGO's real Order Change hand-refresh rule (preserving slot card count & screen positions),
 * with selectable `'index_map'` (default, AppMedia §13) or `'uniform_subset'` (C(5, k) sensitivity bound).
 */
export function evaluateConditionalPlanSuccessRate(
  params: EvaluateConditionalSuccessParams,
): ConditionalHandEnumerationReport {
  const turnIndex = params.turnIndex ?? 0;
  const decks = params.servantDecks ?? {};
  const colorMode: OrderChangeColorMode = params.orderChangeColorMode ?? 'index_map';
  const incapacitated = new Set(params.incapacitatedInstanceIds ?? []);

  const effectiveDeckState =
    params.deckState ??
    createInitialDeckState(params.roster, decks, params.banishedInstanceIds ?? []);
  const deckPool = effectiveDeckState.remainingSlots;

  const frontline = params.roster.frontline.filter(
    (m): m is NonNullable<typeof m> => m !== null,
  );
  const allMembers = [
    ...frontline,
    ...params.roster.backline.filter((m): m is NonNullable<typeof m> => m !== null),
  ];
  const defaultNpUsable: Record<string, boolean | null> = {};
  for (const m of allMembers) {
    defaultNpUsable[m.instanceId] = incapacitated.has(m.instanceId)
      ? false
      : (params.npUsable?.[m.instanceId] ?? true);
  }

  const guaranteedCrit = isCritGuaranteed(params.starsAvailable);
  const baseKill = clampRate(params.baseKillProbability ?? 1);
  const baseBuff = clampRate(params.baseBuffSuccessRate ?? 1);
  const branchOutcomes = params.branchOutcomes ?? {};

  let totalHands = 0;
  let completedHands = 0;
  let pausedHands = 0;
  let failedHands = 0;
  let weightedSuccessSum = 0;
  let usedOrderChange = false;
  let usedMidTurnShuffle = false;

  const branchNodeCounts = new Map<string, { branchNodeId: string; branchId: string; count: number }>();
  const pathCounts = new Map<
    string,
    { pathKey: string; branchHits: Record<string, string>; count: number; completedCount: number }
  >();

  const runSingleEvaluation = (
    initialCards: ObservedCard[],
    chosenDeckIndices: readonly number[],
    overrideIncomingIndices?: readonly number[],
  ) => {
    let swapInfo: { swappedOutId: string; swappedInId: string; swappedCardCount: number } | null = null;
    const obs: BattleObservationSnapshot = {
      progress: {
        totalTurn: turnIndex + 1,
        waveTurn: 1,
        wave: 1,
        justChangedWave: turnIndex === 0,
        stillInPrevWave: false,
        followUpTurn: false,
      },
      roster: {
        frontline: params.roster.frontline.map((m) => (m ? { ...m } : null)),
        backline: params.roster.backline.map((m) => (m ? { ...m } : null)),
        retreated: (params.roster.retreated ?? []).map((m) => ({ ...m })),
      },
      orderChanged: false,
      cards: initialCards.map((c) => ({ ...c })),
      npUsable: { ...defaultNpUsable },
      executionLog: {
        executedGroups: {},
        lastBranchHit: {},
        confirmedSkills: {},
        followUpCount: 0,
        shuffleCountBattle: 0,
        shuffleCountWave: 0,
      },
      onAfterOrderChange: ({ swappedOut, swappedIn }) => {
        const currentCards = obs.cards ?? initialCards;
        const swappedCardCount = currentCards.filter((c) => c.ownerInstanceId === swappedOut.instanceId).length;
        swapInfo = {
          swappedOutId: swappedOut.instanceId,
          swappedInId: swappedIn.instanceId,
          swappedCardCount,
        };
        const swappedInDeck = decks[swappedIn.instanceId] ?? DEFAULT_FIVE_CARD_DECK;
        const remapped = remapHandAfterOrderChange({
          cards: currentCards,
          deckIndices: chosenDeckIndices,
          overrideIncomingIndices,
          swappedOutInstanceId: swappedOut.instanceId,
          swappedInInstanceId: swappedIn.instanceId,
          swappedInDeck,
        });
        return {
          cards: remapped.map((c) => ({
            ...c,
            usable: !incapacitated.has(c.ownerInstanceId ?? ''),
          })),
          npUsable: { [swappedIn.instanceId]: defaultNpUsable[swappedIn.instanceId] ?? true },
        };
      },
    };
    const result = evaluateConditionalTurn(params.plan, turnIndex, obs);
    return { result, swapInfo: swapInfo as { swappedOutId: string; swappedInId: string; swappedCardCount: number } | null };
  };

  const recordOutcome = (
    result: ReturnType<typeof evaluateConditionalTurn>,
    weight: number,
  ) => {
    if (result.executedSteps.some((s) => s.type === 'shuffle')) {
      usedMidTurnShuffle = true;
    }
    if (result.executedSteps.some((s) => s.type === 'orderChange')) {
      usedOrderChange = true;
    }

    const hitEntries = Object.entries(result.branchHits);
    for (const [nodeId, branchId] of hitEntries) {
      const key = `${nodeId}::${branchId}`;
      const existing = branchNodeCounts.get(key);
      if (existing) existing.count += weight;
      else branchNodeCounts.set(key, { branchNodeId: nodeId, branchId, count: weight });
    }

    const pathKey = hitEntries.map(([nodeId, branchId]) => `${nodeId}:${branchId}`).join(' -> ') || 'linear';
    let pathEntry = pathCounts.get(pathKey);
    if (!pathEntry) {
      pathEntry = { pathKey, branchHits: { ...result.branchHits }, count: 0, completedCount: 0 };
      pathCounts.set(pathKey, pathEntry);
    }
    pathEntry.count += weight;

    if (result.status === 'completed') {
      completedHands += weight;
      pathEntry.completedCount += weight;

      let dealRate = baseKill * baseBuff;
      for (const [, branchId] of hitEntries) {
        const ov = branchOutcomes[branchId];
        if (!ov) continue;
        if (typeof ov.killProbability === 'number') {
          dealRate *= clampRate(ov.killProbability) / (baseKill > 0 ? baseKill : 1);
        }
        if (typeof ov.buffSuccessRate === 'number') {
          dealRate *= clampRate(ov.buffSuccessRate);
        }
      }
      weightedSuccessSum += weight * Math.max(0, Math.min(1, dealRate));
    } else if (result.status === 'paused_unknown') {
      pausedHands += weight;
    } else {
      failedHands += weight;
    }
  };

  const evaluateHand = (initialCards: ObservedCard[], chosenDeckIndices: readonly number[]) => {
    totalHands += 1;
    const probe = runSingleEvaluation(initialCards, chosenDeckIndices);
    if (
      colorMode === 'uniform_subset' &&
      probe.swapInfo &&
      probe.swapInfo.swappedCardCount > 0 &&
      probe.swapInfo.swappedCardCount < 5
    ) {
      const subsets = enumerateIndexSubsets(5, probe.swapInfo.swappedCardCount);
      const weight = 1 / subsets.length;
      for (const subset of subsets) {
        const subRun = runSingleEvaluation(initialCards, chosenDeckIndices, subset);
        recordOutcome(subRun.result, weight);
      }
      return;
    }
    recordOutcome(probe.result, 1);
  };

  if (effectiveDeckState.lockedHand) {
    evaluateHand(
      effectiveDeckState.lockedHand.cards.map((c) => ({
        ...c,
        usable: c.usable && !incapacitated.has(c.ownerInstanceId ?? ''),
        ...(guaranteedCrit ? { critRate: 100 } : {}),
      })),
      effectiveDeckState.lockedHand.deckIndices,
    );
  } else {
    const evaluateCombination = (chosen: readonly number[]) => {
      const chosenDeckIndices = chosen.map((idx) => deckPool[idx].deckIndex);
      const initialCards: ObservedCard[] = chosen.map((poolIdx, screenPos) => {
        const ownerId = deckPool[poolIdx].ownerInstanceId;
        return {
          position: screenPos,
          ownerInstanceId: ownerId,
          color: deckPool[poolIdx].color,
          usable: !incapacitated.has(ownerId),
          ...(guaranteedCrit ? { critRate: 100 } : {}),
        };
      });
      evaluateHand(initialCards, chosenDeckIndices);
    };

    const n = deckPool.length;
    const handSize = Math.min(5, n);
    if (handSize === 5 && n >= 5) {
      for (let a = 0; a < n - 4; a++) {
        for (let b = a + 1; b < n - 3; b++) {
          for (let c = b + 1; c < n - 2; c++) {
            for (let d = c + 1; d < n - 1; d++) {
              for (let e = d + 1; e < n; e++) {
                evaluateCombination([a, b, c, d, e]);
              }
            }
          }
        }
      }
    } else if (handSize > 0) {
      evaluateCombination(Array.from({ length: handSize }, (_, i) => i));
    }
  }

  const denom = totalHands > 0 ? totalHands : 1;
  const branchStats: BranchHitStat[] = [...branchNodeCounts.values()].map((entry) => ({
    branchNodeId: entry.branchNodeId,
    branchId: entry.branchId,
    count: roundStat(entry.count),
    rate: entry.count / denom,
  }));
  const pathStats: BranchPathStat[] = [...pathCounts.values()].map((entry) => ({
    pathKey: entry.pathKey,
    branchHits: entry.branchHits,
    count: roundStat(entry.count),
    rate: entry.count / denom,
    completedCount: roundStat(entry.completedCount),
  }));

  const roundedCompleted = roundStat(completedHands);
  const roundedPaused = roundStat(pausedHands);
  const roundedFailed = roundStat(failedHands);
  const rawCoverage = totalHands > 0 ? roundedCompleted / totalHands : 0;
  const rawOverall = totalHands > 0 ? roundStat(weightedSuccessSum) / totalHands : 0;

  return {
    totalHands,
    completedHands: roundedCompleted,
    pausedHands: roundedPaused,
    failedHands: roundedFailed,
    handCoverageRate: Math.abs(rawCoverage - 1) < 1e-9 ? 1 : Math.abs(rawCoverage) < 1e-9 ? 0 : rawCoverage,
    overallSuccessRate: Math.abs(rawOverall - 1) < 1e-9 ? 1 : Math.abs(rawOverall) < 1e-9 ? 0 : rawOverall,
    orderChangePreservedCardCount: true,
    orderChangeColorMode: colorMode,
    usedOrderChange,
    usedMidTurnShuffle,
    deckPoolSize: effectiveDeckState.lockedHand ? effectiveDeckState.lockedHand.cards.length : deckPool.length,
    branchStats,
    pathStats,
  };
}

/**
 * Convenience builder to resolve `servantDecks` from a `Formation` + optional catalog card lookup.
 */
export function buildServantDecksFromFormation(
  formation: Formation,
  partyEditor?: PartyEditorConfig | null,
  cardLookup?: (svtId: number) => readonly number[] | null | undefined,
): { roster: RosterSnapshot; servantDecks: Record<string, CardColor[]> } {
  const roster = buildFormationRoster(formation, partyEditor?.slots);
  const servantDecks: Record<string, CardColor[]> = {};
  const all = [...roster.frontline, ...roster.backline];
  for (const m of all) {
    if (!m) continue;
    const rawCards = m.svtId !== null && cardLookup ? cardLookup(m.svtId) : null;
    servantDecks[m.instanceId] = catalogCardsToDeck(rawCards);
  }
  return { roster, servantDecks };
}

function clampRate(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function roundStat(v: number): number {
  return Math.abs(v - Math.round(v)) < 1e-9 ? Math.round(v) : Number(v.toFixed(4));
}
