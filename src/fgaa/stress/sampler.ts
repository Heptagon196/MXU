import { buildFormationRoster, type RosterSnapshot } from '../actionRoster';
import type { CardColor, ObservedCard } from '../conditionalBattle';
import type { Formation } from '../formation';
import {
  advanceDeckAfterTurn,
  applyCardShuffleToDeckState,
  catalogCardsToDeck,
  createInitialDeckState,
  DEFAULT_FIVE_CARD_DECK,
  remapHandAfterOrderChange,
  type DeckCardSlot,
  type FgoDeckState,
} from '../handProbability';
import type { BattleInputBundle } from '../laplace/types';
import type { PartySlotMeta } from '../partyEditorConfig';
import type {
  CardSlotSnapshot,
  StressCardLetter,
  StressScenario,
  StressTestConfig,
} from './types';

// ============================================================================
// Deterministic Seeded PRNG & Fast Hash Helpers
// ============================================================================

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function createSeededRng(seed: number | string = 1337): () => number {
  let state =
    typeof seed === 'number' && Number.isFinite(seed)
      ? (seed >>> 0) || 0x9e3779b9
      : fnv1a32(String(seed)) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeScenarioSeedHash(parts: {
  rngMode: string;
  randomRoll?: number;
  waveRandoms?: Record<number, number>;
  handsByTurn: readonly (readonly CardSlotSnapshot[])[];
}): string {
  const handSig = parts.handsByTurn
    .map((hand) =>
      hand
        .map(
          (c) =>
            `${c.servantSlot}:${c.ownerInstanceId ?? ''}:${c.cardIndex}:${c.cardType}:${c.immobilized ? 1 : 0}`,
        )
        .join(','),
    )
    .join('|');
  const waveSig = parts.waveRandoms
    ? Object.keys(parts.waveRandoms)
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => `${k}=${parts.waveRandoms![Number(k)]}`)
        .join(',')
    : '';
  const raw = `${parts.rngMode};r=${parts.randomRoll ?? ''};w=${waveSig};h=${handSig}`;
  const h1 = fnv1a32(raw).toString(16).padStart(8, '0');
  const h2 = fnv1a32(`fgaa-stress:${raw}`).toString(16).padStart(8, '0');
  return `${h1}${h2}`;
}

// ============================================================================
// Card Color / Snapshot Conversion Utilities
// ============================================================================

export function cardColorToLetter(color: CardColor): StressCardLetter {
  if (color === 'buster') return 'B';
  if (color === 'quick') return 'Q';
  return 'A';
}

export function cardLetterToColor(letter: StressCardLetter): CardColor {
  if (letter === 'B') return 'buster';
  if (letter === 'Q') return 'quick';
  return 'arts';
}

export function deckSlotsToHandSnapshot(
  slots: readonly DeckCardSlot[],
  roster: RosterSnapshot,
  incapacitatedIds?: ReadonlySet<string>,
): CardSlotSnapshot[] {
  return slots.map((slot, screenIdx) => {
    const member = roster.frontline[slot.frontlineSlot];
    const immobilized = incapacitatedIds?.has(slot.ownerInstanceId) ?? false;
    return {
      slotIndex: screenIdx,
      servantId: member?.svtId ?? null,
      servantSlot: slot.frontlineSlot,
      cardType: cardColorToLetter(slot.color),
      cardIndex: slot.deckIndex,
      immobilized,
      usable: !immobilized,
      ownerInstanceId: slot.ownerInstanceId,
    };
  });
}

export function cardSlotSnapshotsToObservedCards(
  hand: readonly CardSlotSnapshot[],
  roster: RosterSnapshot,
  critRates?: readonly (number | null | undefined)[],
): ObservedCard[] {
  return hand.map((card, pos) => {
    const fallbackOwner = roster.frontline[card.servantSlot]?.instanceId ?? null;
    const crit = critRates?.[pos] ?? card.critRate ?? null;
    return {
      position: pos,
      ownerInstanceId: card.ownerInstanceId ?? fallbackOwner,
      color: cardLetterToColor(card.cardType),
      usable: card.usable ?? !card.immobilized,
      immobilized: card.immobilized ?? false,
      ...(crit !== null && crit !== undefined ? { critRate: crit } : {}),
    };
  });
}

export function remapCardSlotHandAfterOrderChange(params: {
  hand: readonly CardSlotSnapshot[];
  swappedOutInstanceId: string;
  swappedInInstanceId: string;
  swappedInServantId: number | null;
  swappedInDeck: readonly CardColor[];
  overrideIncomingIndices?: readonly number[];
}): CardSlotSnapshot[] {
  const {
    hand,
    swappedOutInstanceId,
    swappedInInstanceId,
    swappedInServantId,
    swappedInDeck,
    overrideIncomingIndices,
  } = params;
  const asObserved: ObservedCard[] = hand.map((c, idx) => ({
    position: idx,
    ownerInstanceId: c.ownerInstanceId ?? null,
    color: cardLetterToColor(c.cardType),
    usable: c.usable ?? !c.immobilized,
    immobilized: c.immobilized ?? false,
    critRate: c.critRate ?? null,
  }));
  const remapped = remapHandAfterOrderChange({
    cards: asObserved,
    deckIndices: hand.map((c) => c.cardIndex),
    overrideIncomingIndices,
    swappedOutInstanceId,
    swappedInInstanceId,
    swappedInDeck,
  });
  return hand.map((orig, idx) => {
    if (orig.ownerInstanceId !== swappedOutInstanceId) {
      return { ...orig };
    }
    const nextObs = remapped[idx];
    return {
      ...orig,
      servantId: swappedInServantId,
      ownerInstanceId: swappedInInstanceId,
      cardType: cardColorToLetter(nextObs.color),
    };
  });
}

export function shuffleCardSlotHand(params: {
  deckState: FgoDeckState;
  roster: RosterSnapshot;
  servantDecks: Record<string, readonly CardColor[]>;
  rng: () => number;
}): { nextDeckState: FgoDeckState; hand: CardSlotSnapshot[] } {
  const { nextState } = applyCardShuffleToDeckState(
    params.deckState,
    params.roster,
    params.servantDecks,
  );
  const picked = pickRandomSlots(nextState.remainingSlots, 5, params.rng);
  return {
    nextDeckState: nextState,
    hand: deckSlotsToHandSnapshot(picked, params.roster),
  };
}

export function resolveServantDecksForFormation(params: {
  formation: Formation;
  roster: RosterSnapshot;
  bundle?: BattleInputBundle | null;
  servantDecks?: Record<string, readonly CardColor[]>;
}): Record<string, readonly CardColor[]> {
  const out: Record<string, readonly CardColor[]> = {};
  const rawServants = (params.bundle?.servants ?? {}) as Record<string, unknown>;

  const allMembers = [
    ...params.roster.frontline,
    ...params.roster.backline,
  ].filter((m): m is NonNullable<typeof m> => m !== null);

  for (const m of allMembers) {
    if (params.servantDecks?.[m.instanceId]) {
      out[m.instanceId] = params.servantDecks[m.instanceId];
      continue;
    }
    if (m.svtId !== null) {
      const entry = rawServants[String(m.svtId)] as { cards?: unknown } | undefined;
      if (entry && Array.isArray(entry.cards) && entry.cards.length >= 5) {
        const nums = entry.cards.map((c) => {
          if (typeof c === 'number') return c;
          const s = String(c).toLowerCase();
          if (s === 'arts' || s === '1') return 1;
          if (s === 'buster' || s === '2') return 2;
          if (s === 'quick' || s === '3') return 3;
          return 0;
        });
        out[m.instanceId] = catalogCardsToDeck(nums);
        continue;
      }
    }
    out[m.instanceId] = DEFAULT_FIVE_CARD_DECK;
  }
  return out;
}

export function computeOwnerBucketKey(hand: readonly CardSlotSnapshot[]): string {
  const counts = [0, 0, 0];
  for (const c of hand) {
    if (c.servantSlot >= 0 && c.servantSlot < 3) {
      counts[c.servantSlot] += 1;
    }
  }
  return `${counts[0]}-${counts[1]}-${counts[2]}`;
}

// ============================================================================
// Combinatorics & Multi-Turn Deck Dealing
// ============================================================================

function nCr(n: number, r: number): number {
  if (r < 0 || r > n) return 0;
  if (r === 0 || r === n) return 1;
  const k = Math.min(r, n - r);
  let res = 1;
  for (let i = 1; i <= k; i++) {
    res = (res * (n - k + i)) / i;
  }
  return Math.round(res);
}

function enumerateCombinations(n: number, k: number): number[][] {
  if (k <= 0) return [[]];
  if (k >= n) return [Array.from({ length: n }, (_, i) => i)];
  const results: number[][] = [];
  const cur: number[] = [];
  const dfs = (start: number) => {
    if (cur.length === k) {
      results.push([...cur]);
      return;
    }
    const maxStart = n - (k - cur.length);
    for (let i = start; i <= maxStart; i++) {
      cur.push(i);
      dfs(i + 1);
      cur.pop();
    }
  };
  dfs(0);
  return results;
}

function pickRandomSlots(
  pool: readonly DeckCardSlot[],
  count: number,
  rng: () => number,
): DeckCardSlot[] {
  const n = pool.length;
  const take = Math.min(count, n);
  const indices = Array.from({ length: n }, (_, i) => i);
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(rng() * (n - i));
    const tmp = indices[i];
    indices[i] = indices[j];
    indices[j] = tmp;
  }
  const chosenIndices = indices.slice(0, take).sort((a, b) => a - b);
  return chosenIndices.map((idx) => pool[idx]);
}

function dealRemainingTurns(params: {
  initialDeckState: FgoDeckState;
  turn1Slots: readonly DeckCardSlot[];
  turnsToDeal: number;
  roster: RosterSnapshot;
  servantDecks: Record<string, readonly CardColor[]>;
  rng: () => number;
}): CardSlotSnapshot[][] {
  const hands: CardSlotSnapshot[][] = [
    deckSlotsToHandSnapshot(params.turn1Slots, params.roster),
  ];
  let state = advanceDeckAfterTurn(
    params.initialDeckState,
    params.turn1Slots,
    params.roster,
    params.servantDecks,
  );
  for (let t = 2; t <= params.turnsToDeal; t++) {
    const picked = pickRandomSlots(state.remainingSlots, 5, params.rng);
    hands.push(deckSlotsToHandSnapshot(picked, params.roster));
    state = advanceDeckAfterTurn(state, picked, params.roster, params.servantDecks);
  }
  return hands;
}

function resolveScenarioRng(
  config: StressTestConfig,
  rng: () => number,
): { randomRoll: number; waveRandoms?: Record<number, number> } {
  if (config.rngMode === 'wave_custom') {
    const waveRandoms = config.customWaveRandoms ?? { 1: 900, 2: 900, 3: 900 };
    const firstRoll = waveRandoms[1] ?? 900;
    return { randomRoll: firstRoll, waveRandoms: { ...waveRandoms } };
  }
  if (config.rngMode === 'sampled') {
    // FGO damage roll is uniform integer in [900, 1099] (0.900..1.099)
    const roll = 900 + Math.floor(rng() * 200);
    return { randomRoll: roll };
  }
  return { randomRoll: 900 };
}

/**
 * Generates deterministic worst-hand heuristics for `fast` profile:
 * - Zero cards for each frontline slot (forces worst-case missing-attacker / missing-support hands)
 * - Balanced split 2-2-1 prioritizing Quick cards first
 */
function buildWorstHandHeuristics(
  deckPool: readonly DeckCardSlot[],
): DeckCardSlot[][] {
  if (deckPool.length <= 5) {
    return [deckPool.slice(0, 5)];
  }
  const bySlot = new Map<number, DeckCardSlot[]>();
  for (const slot of deckPool) {
    const arr = bySlot.get(slot.frontlineSlot) ?? [];
    arr.push(slot);
    bySlot.set(slot.frontlineSlot, arr);
  }
  const slotIds = [...bySlot.keys()].sort((a, b) => a - b);
  const candidates: DeckCardSlot[][] = [];
  const seen = new Set<string>();

  const pushUnique = (picked: DeckCardSlot[]) => {
    if (picked.length !== 5) return;
    const sorted = [...picked].sort((a, b) =>
      a.frontlineSlot !== b.frontlineSlot
        ? a.frontlineSlot - b.frontlineSlot
        : a.deckIndex - b.deckIndex,
    );
    const key = sorted.map((s) => `${s.frontlineSlot}:${s.deckIndex}`).join(',');
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(sorted);
    }
  };

  // Heuristic 1..3: exclude each frontline slot completely (0 cards for that servant)
  for (const excludedSlot of slotIds) {
    const others = deckPool.filter((s) => s.frontlineSlot !== excludedSlot);
    if (others.length >= 5) {
      // Favor Quick/low-multiplier cards first (lower deckIndex in Q->A->B order)
      const sorted = [...others].sort((a, b) => a.deckIndex - b.deckIndex);
      pushUnique(sorted.slice(0, 5));
    }
  }

  // Heuristic 4: all-Quick-leaning spread across active slots (index 0, 1 first)
  const quickFirst = [...deckPool].sort((a, b) => {
    const score = (c: CardColor) => (c === 'quick' ? 0 : c === 'arts' ? 1 : 2);
    return score(a.color) - score(b.color) || a.frontlineSlot - b.frontlineSlot || a.deckIndex - b.deckIndex;
  });
  pushUnique(quickFirst.slice(0, 5));

  return candidates;
}

export interface GenerateScenariosParams {
  formation: Formation;
  partySlots?: readonly PartySlotMeta[];
  bundle?: BattleInputBundle | null;
  servantDecks?: Record<string, readonly CardColor[]>;
  config: StressTestConfig;
  turnsToDeal?: number;
}

/**
 * Generates deterministic stress test scenarios for the requested profile:
 * - `fast`: worst-hand heuristics + 256 deterministic random deals
 * - `standard`: stratified sampling across all (c0, c1, c2) frontline owner-count buckets (default 1,000, up to 3,003)
 * - `exhaustive`: exact C(N, 5) opening deals (3,003 for 3 frontline) with exact weights and Order Change slot-index fidelity
 */
export function generateStressScenarios(
  params: GenerateScenariosParams,
): StressScenario[] {
  const roster = buildFormationRoster(
    params.formation,
    params.partySlots ? [...params.partySlots] : undefined,
  );
  const servantDecks = resolveServantDecksForFormation({
    formation: params.formation,
    roster,
    bundle: params.bundle,
    servantDecks: params.servantDecks,
  });
  const initialDeckState = createInitialDeckState(roster, servantDecks);
  const pool = initialDeckState.remainingSlots;
  const turnsToDeal = Math.max(1, params.turnsToDeal ?? params.config.targetTurnLimit ?? 3);
  const rng = createSeededRng(params.config.seed ?? 'fgaa-p4-1-default-seed');

  const buildScenario = (
    idx: number,
    turn1Slots: readonly DeckCardSlot[],
    weight: number,
    isHeuristic = false,
  ): StressScenario => {
    const handsByTurn = dealRemainingTurns({
      initialDeckState,
      turn1Slots,
      turnsToDeal,
      roster,
      servantDecks,
      rng,
    });
    const { randomRoll, waveRandoms } = resolveScenarioRng(params.config, rng);
    const seedHash = computeScenarioSeedHash({
      rngMode: params.config.rngMode,
      randomRoll,
      waveRandoms,
      handsByTurn,
    });
    return {
      scenarioId: `${params.config.profile}-${idx}`,
      weight,
      rngMode: params.config.rngMode,
      randomRoll,
      ...(waveRandoms ? { waveRandoms } : {}),
      seedHash,
      handsByTurn,
      ownerBucketKey: computeOwnerBucketKey(handsByTurn[0]),
      ...(isHeuristic ? { isHeuristic: true } : {}),
    };
  };

  const handSize = Math.min(5, pool.length);
  if (handSize === 0) {
    return [];
  }

  const totalExactDeals = nCr(pool.length, handSize);

  // 1. Exhaustive (or Standard when requested sampleCount >= totalExactDeals)
  if (
    params.config.profile === 'exhaustive' ||
    (params.config.profile === 'standard' &&
      (params.config.sampleCount ?? 1000) >= totalExactDeals)
  ) {
    const combos = enumerateCombinations(pool.length, handSize);
    const weight = 1 / combos.length;
    return combos.map((combo, idx) =>
      buildScenario(
        idx,
        combo.map((poolIdx) => pool[poolIdx]),
        weight,
      ),
    );
  }

  // 2. Standard: Stratified across all frontline owner-count buckets (c0-c1-c2)
  if (params.config.profile === 'standard') {
    const targetSamples = Math.max(21, Math.min(totalExactDeals, params.config.sampleCount ?? 1000));
    const allCombos = enumerateCombinations(pool.length, handSize);
    const bucketMap = new Map<string, number[][]>();
    for (const combo of allCombos) {
      const counts = [0, 0, 0];
      for (const poolIdx of combo) {
        const slot = pool[poolIdx].frontlineSlot;
        if (slot >= 0 && slot < 3) counts[slot] += 1;
      }
      const key = `${counts[0]}-${counts[1]}-${counts[2]}`;
      const list = bucketMap.get(key) ?? [];
      list.push(combo);
      bucketMap.set(key, list);
    }

    const bucketKeys = [...bucketMap.keys()].sort();
    // Ensure every bucket receives at least 1 sample, then distribute remaining proportionally.
    const allocation = new Map<string, number>();
    let allocated = 0;
    for (const key of bucketKeys) {
      allocation.set(key, 1);
      allocated += 1;
    }
    const remainingBudget = Math.max(0, targetSamples - allocated);
    const remainders: Array<{ key: string; frac: number }> = [];
    let extraAssigned = 0;
    for (const key of bucketKeys) {
      const bucketSize = bucketMap.get(key)!.length;
      const exactExtra = (remainingBudget * bucketSize) / totalExactDeals;
      const whole = Math.min(bucketSize - 1, Math.floor(exactExtra));
      allocation.set(key, 1 + whole);
      extraAssigned += whole;
      remainders.push({ key, frac: exactExtra - whole });
    }
    remainders.sort((a, b) => b.frac - a.frac || a.key.localeCompare(b.key));
    let leftover = remainingBudget - extraAssigned;
    for (const item of remainders) {
      if (leftover <= 0) break;
      const cur = allocation.get(item.key)!;
      const maxCap = bucketMap.get(item.key)!.length;
      if (cur < maxCap) {
        allocation.set(item.key, cur + 1);
        leftover -= 1;
      }
    }

    const scenarios: StressScenario[] = [];
    let scenarioIdx = 0;
    for (const key of bucketKeys) {
      const bucketCombos = bucketMap.get(key)!;
      const take = allocation.get(key)!;
      // Deterministic Fisher-Yates subset selection inside bucket
      const indices = Array.from({ length: bucketCombos.length }, (_, i) => i);
      for (let i = 0; i < take; i++) {
        const j = i + Math.floor(rng() * (indices.length - i));
        const tmp = indices[i];
        indices[i] = indices[j];
        indices[j] = tmp;
      }
      const bucketProb = bucketCombos.length / totalExactDeals;
      const perSampleWeight = bucketProb / take;
      for (let i = 0; i < take; i++) {
        const combo = bucketCombos[indices[i]];
        scenarios.push(
          buildScenario(
            scenarioIdx++,
            combo.map((poolIdx) => pool[poolIdx]),
            perSampleWeight,
          ),
        );
      }
    }
    return scenarios;
  }

  // 3. Fast: Worst-hand heuristics + deterministic random deals (default 256)
  const randomCount = Math.max(1, params.config.sampleCount ?? 256);
  const heuristics = buildWorstHandHeuristics(pool);
  const totalCount = heuristics.length + randomCount;
  const weight = 1 / totalCount;

  const scenarios: StressScenario[] = [];
  let idx = 0;
  for (const hSlots of heuristics) {
    scenarios.push(buildScenario(idx++, hSlots, weight, true));
  }
  for (let i = 0; i < randomCount; i++) {
    const picked = pickRandomSlots(pool, handSize, rng);
    scenarios.push(buildScenario(idx++, picked, weight, false));
  }
  return scenarios;
}
