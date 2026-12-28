/**
 * Pure client-side Plaza Box-Fit & Multi-Dimensional Smart Re-Ranker (Phase 4 P4-6a).
 *
 * PRIVACY INVARIANT:
 * - Strictly ZERO network imports or outbound requests (never imports `ugcBridge` or calls `fetch`).
 * - All Box inventory matching, stability gating, and friend-pool liquidity scoring run 100% locally.
 */

import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import { emptyExtendedSupportCriteria } from '../partyEditorConfig';
import { estimateSupportScarcity } from '../telemetry/liquidityEstimator';
import type { SupportLiquidityProfile, TelemetryServer } from '../telemetry/types';
import { sanitizeTelemetrySummary, sanitizeVerificationMeta } from './partySanitizer';
import type {
  GitHubRepoCollectionPreviewItem,
  LocalVerificationStatus,
  LocalVerificationVerdict,
  OnlinePartyCollectionMeta,
  OnlinePartyMeta,
  PartyBoxFitResult,
  PartyBoxFitTier,
  PlazaFilterOptions,
  PlazaSortMode,
  RankedPlazaItem,
  UgcDiscussionSummary,
  UgcVerificationMeta,
} from './types';
import { getInitialVerificationStatus } from './verificationEngine';

// ============================================================================
// Box-Fit Matching (100% Local)
// ============================================================================

export interface PartyBoxRequirementInput {
  servantIds?: readonly number[] | null;
  craftEssenceIds?: readonly number[] | null;
  /** Optional explicit support servant ID (excluded from own-box requirement). */
  supportServantId?: number | null;
  verification?: UgcVerificationMeta | null;
}

function hasUsableServantSnapshot(
  snapshot: ProfileAccountSnapshot | null | undefined,
): snapshot is ProfileAccountSnapshot {
  if (!snapshot) return false;
  if (Object.keys(snapshot.servants).length > 0) return true;
  return (
    snapshot.coverageByDomain.servants_detail.state === 'confirmed' ||
    snapshot.coverageByDomain.servants_skill_list.state === 'confirmed'
  );
}

function totalEnhancedBoardNodes(
  boards: ProfileAccountSnapshot['classBoards'] | undefined,
): number {
  if (!boards) return 0;
  let total = 0;
  for (const board of Object.values(boards)) {
    for (const node of board.nodes ?? []) {
      if (node.status === 'enhanced') total += 1;
    }
  }
  return total;
}

function maxClassBoardMinRequired(verification: UgcVerificationMeta | null | undefined): number {
  const map = verification?.simulationProof?.assumedRequirements?.classBoardMin;
  if (!map) return 0;
  let max = 0;
  for (const v of Object.values(map)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > max) max = v;
  }
  return max;
}

/**
 * Computes how well a remote party fits the local player's Box snapshot.
 * - `ready`: 0 missing servants, 0 missing CEs (when CE snapshot present), 0 board gaps.
 * - `buildable_or_support`: at most 1 missing servant (coverable by friend support), or all servants
 *   owned with only CE / class-board / grand-board gaps.
 * - `missing_core`: missing >= 2 required servants (or >= 1 non-support servant when support slot is
 *   already explicitly accounted for).
 * - `unknown`: no local Box snapshot or party metadata lacks servant IDs.
 */
export function computePartyBoxFit(
  req: PartyBoxRequirementInput,
  snapshot: ProfileAccountSnapshot | null | undefined,
): PartyBoxFitResult {
  const rawServantIds = (req.servantIds ?? []).filter(
    (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
  );
  if (!hasUsableServantSnapshot(snapshot) || rawServantIds.length === 0) {
    return {
      tier: 'unknown',
      missingServantIds: [],
      missingCeIds: [],
      upgradeableGaps: [],
      supportCoverable: false,
      missingCount: 0,
    };
  }

  // Build available owned servant counts (supports duplicate copies)
  const ownedSvtCounts = new Map<number, number>();
  for (const inst of Object.values(snapshot.servants)) {
    ownedSvtCounts.set(inst.servantId, (ownedSvtCounts.get(inst.servantId) ?? 0) + 1);
  }

  // If explicit supportServantId is specified, remove one occurrence from own requirements
  let supportAlreadyConsumed = false;
  const ownRequiredServants: number[] = [];
  for (const svtId of rawServantIds) {
    if (
      !supportAlreadyConsumed &&
      req.supportServantId !== undefined &&
      req.supportServantId !== null &&
      svtId === req.supportServantId
    ) {
      supportAlreadyConsumed = true;
      continue;
    }
    ownRequiredServants.push(svtId);
  }

  const missingServantIds: number[] = [];
  for (const svtId of ownRequiredServants) {
    const remaining = ownedSvtCounts.get(svtId) ?? 0;
    if (remaining > 0) {
      ownedSvtCounts.set(svtId, remaining - 1);
    } else {
      missingServantIds.push(svtId);
    }
  }

  // Craft Essences check (only if user has CE coverage/records in snapshot)
  const missingCeIds: number[] = [];
  const hasCeSnapshot =
    Object.keys(snapshot.craftEssences).length > 0 ||
    snapshot.coverageByDomain.craft_essences.state === 'confirmed';
  if (hasCeSnapshot && Array.isArray(req.craftEssenceIds)) {
    const ownedCeCounts = new Map<number, number>();
    for (const ce of Object.values(snapshot.craftEssences)) {
      ownedCeCounts.set(ce.ceId, (ownedCeCounts.get(ce.ceId) ?? 0) + Math.max(1, ce.count || 1));
    }
    for (const ceId of req.craftEssenceIds) {
      if (typeof ceId !== 'number' || ceId <= 0) continue;
      const rem = ownedCeCounts.get(ceId) ?? 0;
      if (rem > 0) {
        ownedCeCounts.set(ceId, rem - 1);
      } else {
        missingCeIds.push(ceId);
      }
    }
  }

  // Optional class board / grand board threshold checks from verification metadata
  const upgradeableGaps: string[] = [];
  const classBoardMin = maxClassBoardMinRequired(req.verification);
  if (classBoardMin > 0) {
    const ownedClassNodes = totalEnhancedBoardNodes(snapshot.classBoards);
    if (ownedClassNodes < classBoardMin) {
      upgradeableGaps.push('class_board');
    }
  }
  const grandBoardMin = req.verification?.simulationProof?.assumedRequirements?.grandBoardMin ?? 0;
  if (grandBoardMin > 0) {
    const ownedGrandNodes = totalEnhancedBoardNodes(snapshot.grandClassBoards);
    if (ownedGrandNodes < grandBoardMin) {
      upgradeableGaps.push('grand_board');
    }
  }

  const supportCoverable = !supportAlreadyConsumed && missingServantIds.length === 1;
  let tier: PartyBoxFitTier;
  if (missingServantIds.length === 0 && missingCeIds.length === 0 && upgradeableGaps.length === 0) {
    tier = 'ready';
  } else if (
    (missingServantIds.length === 0 && (missingCeIds.length > 0 || upgradeableGaps.length > 0)) ||
    supportCoverable
  ) {
    tier = 'buildable_or_support';
  } else {
    tier = 'missing_core';
  }

  return {
    tier,
    missingServantIds,
    missingCeIds,
    upgradeableGaps,
    supportCoverable,
    missingCount: missingServantIds.length + missingCeIds.length + upgradeableGaps.length,
  };
}

// ============================================================================
// Multi-Dimensional Plaza Re-Ranker
// ============================================================================

const BOX_TIER_RANK: Record<PartyBoxFitTier, number> = {
  ready: 0,
  buildable_or_support: 1,
  missing_core: 2,
  unknown: 3,
};

const VERIFICATION_TRUST_RANK: Record<LocalVerificationStatus, number> = {
  fits_my_box: 0,
  verified: 1,
  unverified_claim: 2,
  stale: 3,
  waived_unverified: 4,
  none: 5,
  mismatch: 6,
};

export interface RankPlazaOptions {
  sortMode: PlazaSortMode;
  filters?: PlazaFilterOptions;
  accountSnapshot?: ProfileAccountSnapshot | null;
  liquidityProfile?: SupportLiquidityProfile | null;
  localVerdicts?: Record<string, LocalVerificationVerdict> | null;
  server?: TelemetryServer;
  profileId?: string;
}

function regionToTelemetryServer(
  region: string | null | undefined,
  fallback: TelemetryServer = 'CN',
): TelemetryServer {
  const upper = (region ?? '').trim().toUpperCase();
  if (upper === 'CN' || upper === 'JP' || upper === 'NA' || upper === 'TW' || upper === 'KR') {
    return upper;
  }
  if (upper === 'EN' || upper === 'US') return 'NA';
  return fallback;
}

function estimateLocalSupportLiquidityForItem(params: {
  liquidityProfile?: SupportLiquidityProfile | null;
  servantIds?: readonly number[];
  missingServantIds: readonly number[];
  server: TelemetryServer;
  profileId: string;
}): { hitRate: number | null; amortizedSupportCostSec: number | null } {
  const { liquidityProfile, servantIds, missingServantIds, server, profileId } = params;
  if (!liquidityProfile) {
    return { hitRate: null, amortizedSupportCostSec: null };
  }

  // Prefer the missing servant that will be borrowed from support; otherwise probe the last servant ID
  const targetServantId =
    missingServantIds.length === 1
      ? missingServantIds[0]
      : servantIds && servantIds.length > 0
        ? servantIds[servantIds.length - 1]
        : null;

  if (!targetServantId) {
    return { hitRate: null, amortizedSupportCostSec: null };
  }

  const criteria = emptyExtendedSupportCriteria({
    servantId: targetServantId,
    classTab: 'all',
    alsoCheckAll: true,
    alsoCheckMix: true,
  });

  const est = estimateSupportScarcity(liquidityProfile, criteria, {
    server,
    profileId,
  });

  if (est.status !== 'ready') {
    return { hitRate: null, amortizedSupportCostSec: null };
  }

  return {
    hitRate: est.hitRate,
    amortizedSupportCostSec: est.amortizedSupportCostSec,
  };
}

function extractPartyRequirementsFromSummary(item: UgcDiscussionSummary): {
  servantIds: number[];
  craftEssenceIds: number[];
  verification: UgcVerificationMeta | null;
  medianDurationSec: number | null;
} {
  const rawMeta =
    item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
      ? (item.meta as Partial<OnlinePartyMeta> & Partial<OnlinePartyCollectionMeta>)
      : null;

  const verification = sanitizeVerificationMeta(rawMeta?.verification);
  const directTelemetry = sanitizeTelemetrySummary(rawMeta?.telemetrySummary);
  const medianDurationSec =
    verification?.telemetrySummary?.medianDurationSec ??
    directTelemetry?.medianDurationSec ??
    null;

  if (Array.isArray(rawMeta?.servantIds) && rawMeta.servantIds.length > 0) {
    return {
      servantIds: rawMeta.servantIds.filter((id): id is number => typeof id === 'number' && id > 0),
      craftEssenceIds: Array.isArray(rawMeta.craftEssenceIds)
        ? rawMeta.craftEssenceIds.filter((id): id is number => typeof id === 'number' && id > 0)
        : [],
      verification,
      medianDurationSec,
    };
  }

  // Fallback for collection summaries: aggregate previewItems' servants
  if (Array.isArray(rawMeta?.previewItems) && rawMeta.previewItems.length > 0) {
    const firstWithSvts = rawMeta.previewItems.find(
      (p) => Array.isArray(p.servantIds) && p.servantIds.length > 0,
    );
    const firstVerification =
      verification ??
      rawMeta.previewItems
        .map((p) => sanitizeVerificationMeta(p.verification))
        .find((v): v is UgcVerificationMeta => v !== null) ??
      null;
    return {
      servantIds: firstWithSvts?.servantIds ?? [],
      craftEssenceIds: firstWithSvts?.craftEssenceIds ?? [],
      verification: firstVerification,
      medianDurationSec:
        medianDurationSec ?? firstVerification?.telemetrySummary?.medianDurationSec ?? null,
    };
  }

  return {
    servantIds: [],
    craftEssenceIds: [],
    verification,
    medianDurationSec,
  };
}

function applyPlazaFilters<T>(
  ranked: RankedPlazaItem<T>[],
  filters?: PlazaFilterOptions,
): RankedPlazaItem<T>[] {
  if (!filters) return ranked;
  return ranked.filter((entry) => {
    if (filters.excludeMismatch && entry.verificationStatus === 'mismatch') {
      return false;
    }
    if (filters.hideWaivedUnverified && entry.verificationStatus === 'waived_unverified') {
      return false;
    }
    if (filters.excludeCritLuck && entry.usesCritLuck) {
      return false;
    }
    if (filters.minPassRate95) {
      if (entry.effectivePassRate === null || entry.effectivePassRate < 0.95) {
        return false;
      }
    }
    return true;
  });
}

function compareRankedItems<T>(
  a: RankedPlazaItem<T>,
  b: RankedPlazaItem<T>,
  sortMode: PlazaSortMode,
  indexMap: Map<T, number>,
): number {
  if (sortMode === 'default') {
    return (indexMap.get(a.item) ?? 0) - (indexMap.get(b.item) ?? 0);
  }

  // Always demote detected fraud ('mismatch') to the bottom of smart/metric sorts
  const aMismatch = a.verificationStatus === 'mismatch' ? 1 : 0;
  const bMismatch = b.verificationStatus === 'mismatch' ? 1 : 0;
  if (aMismatch !== bMismatch) return aMismatch - bMismatch;

  const aPass = a.effectivePassRate ?? -1;
  const bPass = b.effectivePassRate ?? -1;
  const aDur = a.effectiveDurationSec ?? Number.POSITIVE_INFINITY;
  const bDur = b.effectiveDurationSec ?? Number.POSITIVE_INFINITY;
  const aHit = a.supportHitRate ?? -1;
  const bHit = b.supportHitRate ?? -1;
  const aTier = BOX_TIER_RANK[a.boxFit.tier];
  const bTier = BOX_TIER_RANK[b.boxFit.tier];
  const aTrust = VERIFICATION_TRUST_RANK[a.verificationStatus];
  const bTrust = VERIFICATION_TRUST_RANK[b.verificationStatus];

  if (sortMode === 'box_smart') {
    if (aTier !== bTier) return aTier - bTier;
    if (a.boxFit.missingCount !== b.boxFit.missingCount) {
      return a.boxFit.missingCount - b.boxFit.missingCount;
    }
    if (aTrust !== bTrust) return aTrust - bTrust;
    if (Math.abs(aPass - bPass) > 1e-6) return bPass - aPass;
    if (aDur !== bDur) return aDur - bDur;
    if (Math.abs(aHit - bHit) > 1e-6) return bHit - aHit;
    return (indexMap.get(a.item) ?? 0) - (indexMap.get(b.item) ?? 0);
  }

  if (sortMode === 'stability') {
    if (Math.abs(aPass - bPass) > 1e-6) return bPass - aPass;
    if (aTrust !== bTrust) return aTrust - bTrust;
    if (aTier !== bTier) return aTier - bTier;
    if (aDur !== bDur) return aDur - bDur;
    return (indexMap.get(a.item) ?? 0) - (indexMap.get(b.item) ?? 0);
  }

  // 'efficiency'
  if (aDur !== bDur) return aDur - bDur;
  if (Math.abs(aHit - bHit) > 1e-6) return bHit - aHit;
  if (Math.abs(aPass - bPass) > 1e-6) return bPass - aPass;
  if (aTier !== bTier) return aTier - bTier;
  return (indexMap.get(a.item) ?? 0) - (indexMap.get(b.item) ?? 0);
}

/**
 * Ranks and filters plaza discussion summaries strictly on the local client.
 */
export function rankPlazaDiscussions(
  items: readonly UgcDiscussionSummary[],
  options: RankPlazaOptions,
): RankedPlazaItem<UgcDiscussionSummary>[] {
  const indexMap = new Map<UgcDiscussionSummary, number>();
  items.forEach((item, idx) => indexMap.set(item, idx));

  const fallbackServer = options.server ?? 'CN';
  const profileId = options.profileId ?? options.accountSnapshot?.profileId ?? 'default';

  const evaluated: RankedPlazaItem<UgcDiscussionSummary>[] = items.map((item) => {
    const { servantIds, craftEssenceIds, verification, medianDurationSec } =
      extractPartyRequirementsFromSummary(item);
    const verdict = options.localVerdicts?.[item.id] ?? null;
    const verificationStatus: LocalVerificationStatus =
      verdict?.status ?? getInitialVerificationStatus(verification);

    const boxFit = computePartyBoxFit(
      { servantIds, craftEssenceIds, verification },
      options.accountSnapshot,
    );

    const effectivePassRate =
      verdict?.actualPassRate !== undefined && verdict.actualPassRate !== null
        ? verdict.actualPassRate
        : (verification?.simulationProof?.passRate ?? null);

    const server = regionToTelemetryServer(item.region, fallbackServer);
    const { hitRate, amortizedSupportCostSec } = estimateLocalSupportLiquidityForItem({
      liquidityProfile: options.liquidityProfile,
      servantIds,
      missingServantIds: boxFit.missingServantIds,
      server,
      profileId,
    });

    const effectiveDurationSec =
      medianDurationSec !== null
        ? medianDurationSec + (amortizedSupportCostSec ?? 0)
        : amortizedSupportCostSec;

    return {
      item,
      boxFit,
      verificationStatus,
      verification,
      verdict,
      effectivePassRate,
      medianDurationSec,
      supportHitRate: hitRate,
      amortizedSupportCostSec,
      effectiveDurationSec,
      usesCritLuck: Boolean(verification?.simulationProof?.assumedRequirements.usesCritLuck),
    };
  });

  const filtered = applyPlazaFilters(evaluated, options.filters);
  filtered.sort((a, b) => compareRankedItems(a, b, options.sortMode, indexMap));
  return filtered;
}

/**
 * Ranks and annotates collection preview items (e.g., in `CollectionRepoSubscribeModal.tsx`)
 * using the exact same local Box-Fit, verification status, and liquidity scoring.
 */
export function rankCollectionPreviewItems<
  T extends Pick<
    GitHubRepoCollectionPreviewItem,
    'path' | 'title' | 'servantIds' | 'craftEssenceIds' | 'verification'
  >,
>(items: readonly T[], options: RankPlazaOptions): RankedPlazaItem<T>[] {
  const indexMap = new Map<T, number>();
  items.forEach((item, idx) => indexMap.set(item, idx));

  const server = options.server ?? 'CN';
  const profileId = options.profileId ?? options.accountSnapshot?.profileId ?? 'default';

  const evaluated: RankedPlazaItem<T>[] = items.map((item) => {
    const verification = sanitizeVerificationMeta(item.verification);
    const verdict = options.localVerdicts?.[item.path] ?? null;
    const verificationStatus: LocalVerificationStatus =
      verdict?.status ?? getInitialVerificationStatus(verification);

    const boxFit = computePartyBoxFit(
      {
        servantIds: item.servantIds,
        craftEssenceIds: item.craftEssenceIds,
        verification,
      },
      options.accountSnapshot,
    );

    const effectivePassRate =
      verdict?.actualPassRate !== undefined && verdict.actualPassRate !== null
        ? verdict.actualPassRate
        : (verification?.simulationProof?.passRate ?? null);

    const medianDurationSec = verification?.telemetrySummary?.medianDurationSec ?? null;
    const { hitRate, amortizedSupportCostSec } = estimateLocalSupportLiquidityForItem({
      liquidityProfile: options.liquidityProfile,
      servantIds: item.servantIds,
      missingServantIds: boxFit.missingServantIds,
      server,
      profileId,
    });

    const effectiveDurationSec =
      medianDurationSec !== null
        ? medianDurationSec + (amortizedSupportCostSec ?? 0)
        : amortizedSupportCostSec;

    return {
      item,
      boxFit,
      verificationStatus,
      verification,
      verdict,
      effectivePassRate,
      medianDurationSec,
      supportHitRate: hitRate,
      amortizedSupportCostSec,
      effectiveDurationSec,
      usesCritLuck: Boolean(verification?.simulationProof?.assumedRequirements.usesCritLuck),
    };
  });

  const filtered = applyPlazaFilters(evaluated, options.filters);
  filtered.sort((a, b) => compareRankedItems(a, b, options.sortMode, indexMap));
  return filtered;
}
