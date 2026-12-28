import type { ExtendedSupportCriteria } from '../partyEditorConfig';
import type {
  AnonymousSupportRow,
  SupportDrawKind,
  SupportLiquidityBucketState,
  SupportLiquidityDrawRecord,
  SupportLiquidityProfile,
  SupportLiquiditySnapshotEvent,
  SupportLiquidityTabPool,
  SupportLiquidityTabSnapshot,
  SupportRelaxationSuggestion,
  SupportScarcityEstimate,
  TelemetryServer,
  TelemetrySupportClassTab,
} from './types';

export const MIN_INDEPENDENT_DRAWS = 15;
export const RECENT_WINDOW_DAYS = 7;
export const RECENT_WINDOW_MS = RECENT_WINDOW_DAYS * 86_400_000;
export const RECENT_MAX_DRAWS = 50;
export const EWMA_HALF_LIFE_DAYS = 3;
export const EWMA_HALF_LIFE_MS = EWMA_HALF_LIFE_DAYS * 86_400_000;
export const LONG_WINDOW_DAYS = 30;
export const LONG_WINDOW_MS = LONG_WINDOW_DAYS * 86_400_000;
export const MAX_STORED_RECENT_DRAWS = 300;
export const CACHED_REUSE_OVERLAP_THRESHOLD = 0.6;
export const DEFAULT_MAX_REFRESHES = 5;
export const DEFAULT_SINGLE_SCAN_SEC = 4.0;
export const DEFAULT_REFRESH_COST_SEC = 13.5;

type AnonymousRowCore = Omit<AnonymousSupportRow, 'classTab' | 'rowDigest'>;

export function createEmptyLiquidityProfile(now = Date.now()): SupportLiquidityProfile {
  return {
    schemaVersion: 1,
    updatedAt: now,
    pools: {},
  };
}

export function liquidityPoolKey(
  server: TelemetryServer,
  profileId: string,
  classTab: TelemetrySupportClassTab,
): string {
  return `${server}::${profileId}::${classTab}`;
}

export function stripRowToAnonymousCore(row: AnonymousSupportRow): AnonymousRowCore {
  return {
    servantId: row.servantId ?? null,
    formId: row.formId ?? null,
    ceId: row.ceId ?? null,
    ceMlb: row.ceMlb ?? null,
    ...(row.slot3CeId !== undefined ? { slot3CeId: row.slot3CeId } : {}),
    ...(row.slot3CeMlb !== undefined ? { slot3CeMlb: row.slot3CeMlb } : {}),
    npBucket: row.npBucket ?? null,
    skill10Mask: row.skill10Mask ?? null,
    append2Ten: row.append2Ten ?? null,
    classBoardBucket: row.classBoardBucket ?? null,
    grandBoardBucket: row.grandBoardBucket ?? null,
  };
}

export function canonicalAnonymousBucketKey(row: AnonymousRowCore): string {
  return [
    row.servantId ?? 'x',
    row.formId ?? 'x',
    row.ceId ?? 'x',
    row.ceMlb === null ? 'x' : row.ceMlb ? '1' : '0',
    row.slot3CeId ?? 'x',
    row.slot3CeMlb === undefined || row.slot3CeMlb === null ? 'x' : row.slot3CeMlb ? '1' : '0',
    row.npBucket ?? 'x',
    row.skill10Mask ?? 'x',
    row.append2Ten === null ? 'x' : row.append2Ten ? '1' : '0',
    row.classBoardBucket ?? 'x',
    row.grandBoardBucket ?? 'x',
  ].join(':');
}

function createEmptyTabPool(
  classTab: TelemetrySupportClassTab,
  observedAt: number,
): SupportLiquidityTabPool {
  return {
    classTab,
    totalIndependentDraws: 0,
    totalCachedReuses: 0,
    forcedResetCount: 0,
    recentEwmaDraws: 0,
    lastEwmaUpdatedAt: observedAt,
    lastListSnapshotDigest: null,
    lastTopRowDigests: [],
    currentReuseStreak: 0,
    completedReuseStreaks: 0,
    avgReuseStreak: 1,
    avgScanDurationMs: DEFAULT_SINGLE_SCAN_SEC * 1000,
    recentDraws: [],
    buckets: {},
  };
}

/** Computes fraction of overlapping top-row digests between two list views. */
export function computeTopRowOverlapRatio(prev: string[], next: string[]): number {
  if (prev.length === 0 || next.length === 0) return 0;
  const prevSet = new Set(prev);
  let hits = 0;
  for (const d of next) {
    if (prevSet.has(d)) hits += 1;
  }
  const denom = Math.max(1, Math.min(prev.length, next.length));
  return hits / denom;
}

/**
 * Deduplicates rows observed across repeated scrolls / static-frame rechecks
 * within the exact same `(refreshAttempt, classTab)` scan.
 */
function deduplicateSnapshotRows(rows: AnonymousSupportRow[]): {
  dedupedRows: AnonymousRowCore[];
  bucketKeys: string[];
} {
  const seenRowDigests = new Set<string>();
  const seenBucketKeys = new Set<string>();
  const dedupedRows: AnonymousRowCore[] = [];

  for (const row of rows) {
    const core = stripRowToAnonymousCore(row);
    const bKey = canonicalAnonymousBucketKey(core);
    const rDigest = row.rowDigest && row.rowDigest.length > 0 ? row.rowDigest : bKey;
    if (seenRowDigests.has(rDigest)) {
      continue;
    }
    seenRowDigests.add(rDigest);
    if (!seenBucketKeys.has(bKey)) {
      seenBucketKeys.add(bKey);
      dedupedRows.push(core);
    }
  }

  return {
    dedupedRows,
    bucketKeys: [...seenBucketKeys],
  };
}

/**
 * Merges duplicate `(refreshAttempt, classTab)` snapshots inside a single event
 * (for example, scrolling up and down on the same refresh page).
 */
function mergeSameRefreshTabSnapshots(
  snapshots: SupportLiquidityTabSnapshot[],
): SupportLiquidityTabSnapshot[] {
  const orderedKeys: string[] = [];
  const merged = new Map<string, SupportLiquidityTabSnapshot>();

  for (const snap of snapshots) {
    const key = `${snap.refreshAttempt}::${snap.classTab}`;
    const existing = merged.get(key);
    if (!existing) {
      orderedKeys.push(key);
      merged.set(key, {
        classTab: snap.classTab,
        refreshAttempt: snap.refreshAttempt,
        listSnapshotDigest: snap.listSnapshotDigest,
        topRowDigests: [...snap.topRowDigests],
        rows: [...snap.rows],
      });
    } else {
      existing.rows.push(...snap.rows);
      if (existing.topRowDigests.length === 0 && snap.topRowDigests.length > 0) {
        existing.topRowDigests = [...snap.topRowDigests];
      }
      if (!existing.listSnapshotDigest && snap.listSnapshotDigest) {
        existing.listSnapshotDigest = snap.listSnapshotDigest;
      }
    }
  }

  return orderedKeys.map((k) => merged.get(k)!);
}

/** Computes effective average L_reuse >= 1 including both completed streaks and the current streak. */
export function effectiveReuseStreakAvg(pool: SupportLiquidityTabPool): number {
  const completed = Math.max(0, pool.completedReuseStreaks);
  const current = Math.max(0, pool.currentReuseStreak);
  if (completed === 0 && current === 0) return 1;
  if (current === 0) return Math.max(1, pool.avgReuseStreak);
  const completedSum = pool.avgReuseStreak * completed;
  return Math.max(1, (completedSum + current) / (completed + 1));
}

function classifyTabDraw(
  pool: SupportLiquidityTabPool,
  snap: SupportLiquidityTabSnapshot,
  forcedResetPopup: boolean,
): SupportDrawKind {
  if (pool.lastListSnapshotDigest === null) {
    return 'independent_draw';
  }
  if (forcedResetPopup) {
    return 'independent_draw';
  }

  const sameDigest =
    snap.listSnapshotDigest.length > 0 &&
    snap.listSnapshotDigest === pool.lastListSnapshotDigest;
  const overlap = computeTopRowOverlapRatio(pool.lastTopRowDigests, snap.topRowDigests);
  const highOverlap =
    sameDigest ||
    (pool.lastTopRowDigests.length > 0 &&
      snap.topRowDigests.length > 0 &&
      overlap >= CACHED_REUSE_OVERLAP_THRESHOLD);

  if (snap.refreshAttempt > 0) {
    // Manual refresh clicked: only counts as independent_draw when list content actually changed.
    return highOverlap ? 'cached_reuse' : 'independent_draw';
  }

  // Initial entry (refreshAttempt === 0): adaptively detect cached reuse vs post-battle auto-refresh.
  return highOverlap ? 'cached_reuse' : 'independent_draw';
}

function decayFactor(dtMs: number): number {
  if (dtMs <= 0) return 1;
  return Math.pow(0.5, dtMs / EWMA_HALF_LIFE_MS);
}

export interface IngestLiquidityResult {
  profile: SupportLiquidityProfile;
  classifications: Array<{
    classTab: TelemetrySupportClassTab;
    refreshAttempt: number;
    drawKind: SupportDrawKind;
  }>;
}

/**
 * Pure adaptive ingestion of a passive `SupportLiquiditySnapshotEvent`.
 * Never hardcodes server cache rules; distinguishes `independent_draw` vs `cached_reuse`
 * strictly from anonymous list digests & top-row overlap.
 */
export function ingestSupportLiquiditySnapshot(
  current: SupportLiquidityProfile,
  event: SupportLiquiditySnapshotEvent,
): IngestLiquidityResult {
  const next: SupportLiquidityProfile = {
    schemaVersion: 1,
    updatedAt: Math.max(current.updatedAt, event.observedAt),
    pools: structuredClone(current.pools),
  };
  const classifications: IngestLiquidityResult['classifications'] = [];
  const mergedSnaps = mergeSameRefreshTabSnapshots(event.tabSnapshots);
  const forcedReset = Boolean(event.forcedResetPopup);

  for (const snap of mergedSnaps) {
    const key = liquidityPoolKey(event.server, event.profileId, snap.classTab);
    const pool = next.pools[key] ?? createEmptyTabPool(snap.classTab, event.observedAt);
    next.pools[key] = pool;

    const drawKind = classifyTabDraw(pool, snap, forcedReset);
    classifications.push({
      classTab: snap.classTab,
      refreshAttempt: snap.refreshAttempt,
      drawKind,
    });

    if (event.scanDurationMs !== undefined && event.scanDurationMs > 0) {
      pool.avgScanDurationMs =
        pool.avgScanDurationMs > 0
          ? pool.avgScanDurationMs * 0.8 + event.scanDurationMs * 0.2
          : event.scanDurationMs;
    }

    if (drawKind === 'cached_reuse') {
      // Do NOT increment totalIndependentDraws or bucket numerators!
      pool.totalCachedReuses += 1;
      pool.currentReuseStreak = Math.max(1, pool.currentReuseStreak) + 1;
      continue;
    }

    // Independent draw: close prior reuse streak (if any) into completed running average
    if (pool.currentReuseStreak > 0) {
      const prevSum = pool.avgReuseStreak * pool.completedReuseStreaks;
      pool.completedReuseStreaks += 1;
      pool.avgReuseStreak = (prevSum + pool.currentReuseStreak) / pool.completedReuseStreaks;
    }
    pool.currentReuseStreak = 1;
    if (forcedReset) {
      pool.forcedResetCount += 1;
    }

    pool.lastListSnapshotDigest = snap.listSnapshotDigest;
    pool.lastTopRowDigests = [...snap.topRowDigests];

    const { dedupedRows, bucketKeys } = deduplicateSnapshotRows(snap.rows);

    // Update EWMA counters with 3-day half-life
    const dt = Math.max(0, event.observedAt - pool.lastEwmaUpdatedAt);
    const decay = decayFactor(dt);
    pool.recentEwmaDraws = pool.recentEwmaDraws * decay + 1;
    for (const bucket of Object.values(pool.buckets)) {
      bucket.recentEwmaHits *= decay;
    }
    pool.lastEwmaUpdatedAt = Math.max(pool.lastEwmaUpdatedAt, event.observedAt);

    // Record each distinct bucket at most once per independent draw
    const rowByBucket = new Map<string, AnonymousRowCore>();
    for (const row of dedupedRows) {
      rowByBucket.set(canonicalAnonymousBucketKey(row), row);
    }
    for (const bKey of bucketKeys) {
      const sample = rowByBucket.get(bKey)!;
      const existing: SupportLiquidityBucketState | undefined = pool.buckets[bKey];
      if (existing) {
        existing.longWindowHits += 1;
        existing.recentEwmaHits += 1;
        existing.lastSeenAt = event.observedAt;
      } else {
        pool.buckets[bKey] = {
          bucketKey: bKey,
          sample,
          longWindowHits: 1,
          recentEwmaHits: 1,
          lastSeenAt: event.observedAt,
        };
      }
    }

    const drawRecord: SupportLiquidityDrawRecord = {
      observedAt: event.observedAt,
      drawKind: 'independent_draw',
      matchedBucketKeys: bucketKeys,
      rows: dedupedRows,
    };
    pool.recentDraws.push(drawRecord);

    // Prune rolling 30-day history & cap stored draw records
    const longCutoff = event.observedAt - LONG_WINDOW_MS;
    pool.recentDraws = pool.recentDraws
      .filter((d) => d.observedAt >= longCutoff)
      .slice(-MAX_STORED_RECENT_DRAWS);
    pool.totalIndependentDraws = pool.recentDraws.length;

    // Recompute longWindowHits from pruned 30-day window so stale buckets age out cleanly
    const prunedCounts = new Map<string, number>();
    for (const d of pool.recentDraws) {
      for (const bk of d.matchedBucketKeys) {
        prunedCounts.set(bk, (prunedCounts.get(bk) ?? 0) + 1);
      }
    }
    for (const [bk, bucket] of Object.entries(pool.buckets)) {
      const count = prunedCounts.get(bk) ?? 0;
      if (count === 0 && bucket.recentEwmaHits < 1e-4) {
        delete pool.buckets[bk];
      } else {
        bucket.longWindowHits = count;
      }
    }
  }

  return { profile: next, classifications };
}

/**
 * Checks whether an anonymous support row satisfies a user's `ExtendedSupportCriteria`.
 * Uses strictly anonymous discrete fields (never touches friend names).
 */
export function matchesAnonymousSupportRow(
  row: AnonymousRowCore,
  criteria: ExtendedSupportCriteria,
): boolean {
  if (criteria.servantId !== null && row.servantId !== criteria.servantId) {
    return false;
  }
  if (criteria.formId !== null) {
    const targetForm = String(criteria.formId);
    if (row.formId === null || row.formId !== targetForm) {
      return false;
    }
  }
  if (criteria.minNpLevel !== null) {
    if (row.npBucket === null || row.npBucket < criteria.minNpLevel) {
      return false;
    }
  }

  // Active skills 1..3: bitmask tracks ==10; if user requires 10, require the corresponding bit.
  for (let i = 0; i < 3; i += 1) {
    const minSkill = criteria.minSkillLevels[i] ?? null;
    if (minSkill !== null && minSkill >= 10) {
      if (row.skill10Mask === null || (row.skill10Mask & (1 << i)) === 0) {
        return false;
      }
    }
  }

  // Append skill 2 (Mana Loading) == 10
  const minAppend2 = criteria.minAppendLevels[1] ?? null;
  if (minAppend2 !== null && minAppend2 >= 10) {
    if (row.append2Ten !== true) {
      return false;
    }
  }

  // Class score & grand score buckets
  if (criteria.classScore !== null) {
    if (row.classBoardBucket === null || row.classBoardBucket < criteria.classScore) {
      return false;
    }
  }
  if (criteria.grandScore !== null) {
    if (row.grandBoardBucket === null || row.grandBoardBucket < criteria.grandScore) {
      return false;
    }
  }

  // Slot 1 normal CE candidates
  if (criteria.normalCeCandidates.length > 0) {
    const matched1 =
      row.ceId !== null &&
      criteria.normalCeCandidates.some(
        (cand) => cand.ceId === row.ceId && (!cand.requireMlb || row.ceMlb === true),
      );
    if (!matched1) return false;
  }

  // Slot 3 extra CE candidates (Grand list only)
  if (criteria.grandSupport && criteria.extraCeCandidates.length > 0) {
    const matched3 =
      row.slot3CeId !== undefined &&
      row.slot3CeId !== null &&
      criteria.extraCeCandidates.some(
        (cand) => cand.ceId === row.slot3CeId && (!cand.requireMlb || row.slot3CeMlb === true),
      );
    if (!matched3) return false;
  }

  return true;
}

export interface EstimateScarcityOptions {
  server: TelemetryServer;
  profileId: string;
  /** Resolved concrete FGO class tab when criteria.classTab is 'class' or 'current'. */
  resolvedClassTab?: TelemetrySupportClassTab;
  nowMs?: number;
  preferredWindow?: 'recent_7d_ewma' | 'long_30d';
  maxRefreshes?: number;
  refreshCostSec?: number;
  singleScanSec?: number;
}

function resolveEvaluatedTabs(
  criteria: ExtendedSupportCriteria,
  resolvedClassTab?: TelemetrySupportClassTab,
): TelemetrySupportClassTab[] {
  const tabs: TelemetrySupportClassTab[] = [];
  const pushUnique = (tab: TelemetrySupportClassTab) => {
    if (!tabs.includes(tab)) tabs.push(tab);
  };

  if (criteria.classTab === 'all') {
    pushUnique('ALL');
  } else if (criteria.classTab === 'mix') {
    pushUnique('MIX');
  } else {
    pushUnique(resolvedClassTab ?? 'ALL');
  }

  if (criteria.alsoCheckAll) pushUnique('ALL');
  if (criteria.alsoCheckMix || criteria.allowStoryNpcFallback) pushUnique('MIX');
  return tabs;
}

function computePoolHitRate(
  pool: SupportLiquidityTabPool,
  criteria: ExtendedSupportCriteria,
  nowMs: number,
  preferredWindow: 'recent_7d_ewma' | 'long_30d',
): {
  independentDraws: number;
  hitRate: number;
  windowUsed: 'recent_7d_ewma' | 'long_30d';
} {
  const longCutoff = nowMs - LONG_WINDOW_MS;
  const longDraws = pool.recentDraws.filter((d) => d.observedAt >= longCutoff);
  const recentCutoff = nowMs - RECENT_WINDOW_MS;
  const recentDraws = longDraws
    .filter((d) => d.observedAt >= recentCutoff)
    .slice(-RECENT_MAX_DRAWS);

  if (preferredWindow === 'recent_7d_ewma' && recentDraws.length > 0) {
    // Use 7-day / 50-draw window with 3-day half-life EWMA weighting
    let weightedHits = 0;
    let weightedTotal = 0;
    for (const draw of recentDraws) {
      const ageMs = Math.max(0, nowMs - draw.observedAt);
      const w = decayFactor(ageMs);
      weightedTotal += w;
      if (draw.rows.some((row) => matchesAnonymousSupportRow(row, criteria))) {
        weightedHits += w;
      }
    }
    return {
      independentDraws: longDraws.length,
      hitRate: weightedTotal > 0 ? Math.min(1, Math.max(0, weightedHits / weightedTotal)) : 0,
      windowUsed: 'recent_7d_ewma',
    };
  }

  // Fallback to 30-day baseline window
  let hits = 0;
  for (const draw of longDraws) {
    if (draw.rows.some((row) => matchesAnonymousSupportRow(row, criteria))) {
      hits += 1;
    }
  }
  return {
    independentDraws: longDraws.length,
    hitRate: longDraws.length > 0 ? hits / longDraws.length : 0,
    windowUsed: 'long_30d',
  };
}

/**
 * Estimates support scarcity, cold-start refreshes, and amortized per-run support cost.
 * Strictly returns `status: 'insufficient_samples'` whenever independent draws < 15.
 */
export function estimateSupportScarcity(
  profile: SupportLiquidityProfile | null,
  criteria: ExtendedSupportCriteria,
  options: EstimateScarcityOptions,
): SupportScarcityEstimate {
  const nowMs = options.nowMs ?? Date.now();
  const preferredWindow = options.preferredWindow ?? 'recent_7d_ewma';
  const maxRefreshes = options.maxRefreshes ?? DEFAULT_MAX_REFRESHES;
  const refreshCostSec = options.refreshCostSec ?? DEFAULT_REFRESH_COST_SEC;
  const tabsEvaluated = resolveEvaluatedTabs(criteria, options.resolvedClassTab);

  if (!profile) {
    return {
      status: 'insufficient_samples',
      independentDraws: 0,
      minRequiredDraws: MIN_INDEPENDENT_DRAWS,
      hitRate: null,
      coldStartRefreshes: null,
      reuseStreakAvg: 1,
      amortizedRefreshesPerRun: null,
      amortizedSupportCostSec: null,
      cachedReuseDetected: false,
      windowUsed: preferredWindow,
      tabsEvaluated,
    };
  }

  const tabStats: Array<{
    pool: SupportLiquidityTabPool;
    independentDraws: number;
    hitRate: number;
    windowUsed: 'recent_7d_ewma' | 'long_30d';
  }> = [];

  for (const tab of tabsEvaluated) {
    const pool = profile.pools[liquidityPoolKey(options.server, options.profileId, tab)];
    if (!pool) continue;
    const stats = computePoolHitRate(pool, criteria, nowMs, preferredWindow);
    if (stats.independentDraws > 0) {
      tabStats.push({ pool, ...stats });
    }
  }

  if (tabStats.length === 0) {
    return {
      status: 'insufficient_samples',
      independentDraws: 0,
      minRequiredDraws: MIN_INDEPENDENT_DRAWS,
      hitRate: null,
      coldStartRefreshes: null,
      reuseStreakAvg: 1,
      amortizedRefreshesPerRun: null,
      amortizedSupportCostSec: null,
      cachedReuseDetected: false,
      windowUsed: preferredWindow,
      tabsEvaluated,
    };
  }

  // Never double-count draws across tabs scanned in the same refresh cycle: use max independent draws across evaluated tabs
  const independentDraws = Math.max(...tabStats.map((t) => t.independentDraws));
  const reuseStreakAvg =
    tabStats.reduce((sum, t) => sum + effectiveReuseStreakAvg(t.pool), 0) / tabStats.length;
  const cachedReuseDetected = reuseStreakAvg > 1.15;
  const windowUsed = tabStats.some((t) => t.windowUsed === 'recent_7d_ewma')
    ? 'recent_7d_ewma'
    : 'long_30d';

  if (independentDraws < MIN_INDEPENDENT_DRAWS) {
    return {
      status: 'insufficient_samples',
      independentDraws,
      minRequiredDraws: MIN_INDEPENDENT_DRAWS,
      hitRate: null,
      coldStartRefreshes: null,
      reuseStreakAvg,
      amortizedRefreshesPerRun: null,
      amortizedSupportCostSec: null,
      cachedReuseDetected,
      windowUsed,
      tabsEvaluated,
    };
  }

  // Combine per-tab hit probabilities (independent draws per refresh cycle across checked tabs)
  let missProb = 1;
  for (const t of tabStats) {
    if (t.independentDraws >= MIN_INDEPENDENT_DRAWS || tabStats.length === 1) {
      missProb *= 1 - t.hitRate;
    }
  }
  const hitRate = Math.min(1, Math.max(0, 1 - missProb));
  const coldStartRefreshes =
    hitRate <= 1e-6 ? maxRefreshes : Math.min(maxRefreshes, (1 - hitRate) / hitRate);
  const amortizedRefreshesPerRun = coldStartRefreshes / Math.max(1, reuseStreakAvg);
  const avgScanSec =
    options.singleScanSec ??
    tabStats.reduce((sum, t) => sum + t.pool.avgScanDurationMs / 1000, 0) / tabStats.length;
  const amortizedSupportCostSec = avgScanSec + amortizedRefreshesPerRun * refreshCostSec;

  return {
    status: 'ready',
    independentDraws,
    minRequiredDraws: MIN_INDEPENDENT_DRAWS,
    hitRate,
    coldStartRefreshes,
    reuseStreakAvg,
    amortizedRefreshesPerRun,
    amortizedSupportCostSec,
    cachedReuseDetected,
    windowUsed,
    tabsEvaluated,
  };
}

/**
 * Performs single-dimension relaxation sensitivity analysis against the local friend pool.
 * Never mutates the user's criteria — returns ranked opt-in patch suggestions.
 */
export function computeRelaxationSuggestions(
  profile: SupportLiquidityProfile | null,
  criteria: ExtendedSupportCriteria,
  options: EstimateScarcityOptions,
): SupportRelaxationSuggestion[] {
  const baseline = estimateSupportScarcity(profile, criteria, options);
  if (baseline.status !== 'ready' || baseline.hitRate === null || baseline.amortizedSupportCostSec === null) {
    return [];
  }

  const baseRate = baseline.hitRate;
  const baseSec = baseline.amortizedSupportCostSec;
  const candidates: Array<{
    dimension: SupportRelaxationSuggestion['dimension'];
    labelKey: string;
    fromValue: string | number | boolean | null;
    toValue: string | number | boolean | null;
    patch: Partial<ExtendedSupportCriteria>;
  }> = [];

  // 1. Relax minNpLevel (step down by 1, and also check NP 1 / unrestricted)
  if (criteria.minNpLevel !== null && criteria.minNpLevel > 1) {
    const stepped = criteria.minNpLevel - 1;
    candidates.push({
      dimension: 'minNpLevel',
      labelKey: 'telemetry.liquidity.relax.minNpLevel',
      fromValue: criteria.minNpLevel,
      toValue: stepped,
      patch: { minNpLevel: stepped },
    });
    if (stepped > 1) {
      candidates.push({
        dimension: 'minNpLevel',
        labelKey: 'telemetry.liquidity.relax.minNpLevelAny',
        fromValue: criteria.minNpLevel,
        toValue: 1,
        patch: { minNpLevel: 1 },
      });
    }
  }

  // 2. Relax CE MLB requirement on normalCeCandidates
  if (criteria.normalCeCandidates.some((c) => c.requireMlb)) {
    candidates.push({
      dimension: 'ceMlb',
      labelKey: 'telemetry.liquidity.relax.ceMlb',
      fromValue: true,
      toValue: false,
      patch: {
        normalCeCandidates: criteria.normalCeCandidates.map((c) => ({
          ...c,
          requireMlb: false,
        })),
      },
    });
  }

  // 3. Relax active skills == 10
  if (criteria.minSkillLevels.some((lv) => lv !== null && lv >= 10)) {
    candidates.push({
      dimension: 'activeSkills',
      labelKey: 'telemetry.liquidity.relax.activeSkills',
      fromValue: '10/10/10',
      toValue: null,
      patch: { minSkillLevels: [null, null, null] },
    });
  }

  // 4. Relax Append 2 == 10
  if ((criteria.minAppendLevels[1] ?? null) !== null && (criteria.minAppendLevels[1] ?? 0) >= 10) {
    const nextAppend = [...criteria.minAppendLevels];
    nextAppend[1] = null;
    candidates.push({
      dimension: 'append2',
      labelKey: 'telemetry.liquidity.relax.append2',
      fromValue: criteria.minAppendLevels[1],
      toValue: null,
      patch: { minAppendLevels: nextAppend },
    });
  }

  // 5. Relax classScore
  if (criteria.classScore !== null && criteria.classScore > 0) {
    const lowered = Math.max(0, criteria.classScore - 500);
    candidates.push({
      dimension: 'classScore',
      labelKey: 'telemetry.liquidity.relax.classScore',
      fromValue: criteria.classScore,
      toValue: lowered === 0 ? null : lowered,
      patch: { classScore: lowered === 0 ? null : lowered },
    });
  }

  // 6. Relax grandScore
  if (criteria.grandScore !== null && criteria.grandScore > 0) {
    const lowered = Math.max(0, criteria.grandScore - 500);
    candidates.push({
      dimension: 'grandScore',
      labelKey: 'telemetry.liquidity.relax.grandScore',
      fromValue: criteria.grandScore,
      toValue: lowered === 0 ? null : lowered,
      patch: { grandScore: lowered === 0 ? null : lowered },
    });
  }

  // 7. Also check ALL tab
  if (!criteria.alsoCheckAll && criteria.classTab !== 'all') {
    candidates.push({
      dimension: 'alsoCheckAll',
      labelKey: 'telemetry.liquidity.relax.alsoCheckAll',
      fromValue: false,
      toValue: true,
      patch: { alsoCheckAll: true },
    });
  }

  // 8. Also check MIX tab
  if (!criteria.alsoCheckMix && criteria.classTab !== 'mix') {
    candidates.push({
      dimension: 'alsoCheckMix',
      labelKey: 'telemetry.liquidity.relax.alsoCheckMix',
      fromValue: false,
      toValue: true,
      patch: { alsoCheckMix: true },
    });
  }

  // 9. Relax formId
  if (criteria.formId !== null) {
    candidates.push({
      dimension: 'formId',
      labelKey: 'telemetry.liquidity.relax.formId',
      fromValue: criteria.formId,
      toValue: null,
      patch: { formId: null },
    });
  }

  const results: SupportRelaxationSuggestion[] = [];
  for (const cand of candidates) {
    const relaxed = { ...criteria, ...cand.patch } as ExtendedSupportCriteria;
    const est = estimateSupportScarcity(profile, relaxed, options);
    if (est.status !== 'ready' || est.hitRate === null || est.amortizedSupportCostSec === null) {
      continue;
    }
    const lift = est.hitRate - baseRate;
    if (lift > 0.005) {
      results.push({
        dimension: cand.dimension,
        labelKey: cand.labelKey,
        fromValue: cand.fromValue,
        toValue: cand.toValue,
        newHitRate: est.hitRate,
        hitRateLift: lift,
        savedSecPerRun: Math.max(0, baseSec - est.amortizedSupportCostSec),
        patch: cand.patch,
      });
    }
  }

  // Deduplicate by dimension keeping the best lift per dimension if identical, or allow stepped NP
  results.sort((a, b) => b.hitRateLift - a.hitRateLift || b.savedSecPerRun - a.savedSecPerRun);
  return results;
}
