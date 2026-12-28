import type { ExtendedSupportCriteria } from '../partyEditorConfig';

// ============================================================================
// Core Enums & Primitive Types (Phase 4 P4-3)
// ============================================================================

export type TelemetryServer = 'CN' | 'JP' | 'NA' | 'TW' | 'KR';

export type TelemetryDeviceClass =
  | 'windows_emu'
  | 'android_local'
  | 'android_vdisplay';

export type RunBreakdownOutcome =
  | 'completed'
  | 'fallback_followup'
  | 'manual_takeover'
  | 'failed'
  | 'stopped';

export type TelemetrySupportClassTab =
  | 'ALL'
  | 'SABER'
  | 'ARCHER'
  | 'LANCER'
  | 'RIDER'
  | 'CASTER'
  | 'ASSASSIN'
  | 'BERSERKER'
  | 'EXTRA'
  | 'EXTRA1'
  | 'EXTRA2'
  | 'MIX';

export type SupportDrawKind = 'independent_draw' | 'cached_reuse';

export type TelemetryClearScope = 'runs' | 'liquidity' | 'all';

// ============================================================================
// 1. Run Phase Breakdown & Monthly Rollup
// ============================================================================

export interface RunPhaseDurationsMs {
  /** Quest navigation time (0ms on consecutive repeat runs). */
  navigation: number;
  /** Support list scanning, scrolling, and refresh wait time. */
  supportSearch: number;
  /** Active/master skill and order-change execution time. */
  skillPhase: number;
  /** Card selection, attack, and NP animation time for planned turns. */
  attackAndNp: number;
  /** Extra turns beyond planned turn count (follow-up cleanup). */
  followupExtra: number;
  /** Post-battle settlement, bond, drops, and repeat click time. */
  settlement: number;
}

export interface RunBreakdownRecord {
  schemaVersion: 1;
  runId: string;
  /** Local anonymous profile UUID — never corresponds to in-game UID. */
  profileId: string;
  server: TelemetryServer;
  deviceClass: TelemetryDeviceClass;
  questId: string;
  planId: string;
  /** Versioned fingerprint of the battle plan so edits segment telemetry cleanly. */
  planFingerprint: string;
  /** Unix epoch milliseconds when this run started. */
  startedAt: number;
  outcome: RunBreakdownOutcome;
  /** True when manual pause, manual takeover, or network retry occurred. */
  contaminated?: boolean;
  turnsActual: number;
  turnsPlanned: number;
  supportRefreshCount: number;
  supportScrollCount: number;
  phasesMs: RunPhaseDurationsMs;
  /** Observed material drops keyed by item ID (omitted if drop tracking disabled). */
  dropsObserved?: Record<string, number>;
}

/**
 * Compacted monthly aggregate generated when `runs-breakdown.jsonl` exceeds
 * 180 days or 20,000 records. Keyed by (month, server, deviceClass, questId, planFingerprint).
 */
export interface MonthlyRunRollup {
  schemaVersion: 1;
  /** YYYY-MM in UTC. */
  month: string;
  server: TelemetryServer;
  deviceClass: TelemetryDeviceClass;
  questId: string;
  planId: string;
  planFingerprint: string;
  totalRuns: number;
  cleanRuns: number;
  completedRuns: number;
  contaminatedRuns: number;
  plannedTurnRuns: number;
  totalSupportRefreshes: number;
  totalSupportScrolls: number;
  /** Sum of clean-run phase durations in ms (divide by cleanRuns for mean). */
  cleanPhaseTotalsMs: RunPhaseDurationsMs;
  /** Sum of clean-run total durations in ms. */
  cleanTotalDurationMs: number;
  /** Sum of all-run turnsActual. */
  totalTurnsActual: number;
  /** Sum of all-run turnsPlanned. */
  totalTurnsPlanned: number;
  dropsObserved?: Record<string, number>;
}

export interface RunTelemetryFilter {
  profileId?: string;
  server?: TelemetryServer;
  deviceClass?: TelemetryDeviceClass;
  questId?: string;
  planId?: string;
  planFingerprint?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface RunTelemetryTrendPoint {
  startedAt: number;
  runId: string;
  totalDurationMs: number;
  phasesMs: RunPhaseDurationsMs;
  turnsActual: number;
  supportRefreshCount: number;
  contaminated: boolean;
  outcome: RunBreakdownOutcome;
}

export interface RunTelemetrySummary {
  deviceClass: TelemetryDeviceClass;
  server: TelemetryServer | null;
  planId: string | null;
  questId: string | null;
  /** Total runs including contaminated/failed/stopped runs. */
  sampleCount: number;
  /** Non-contaminated runs used for clean mean/median timing. */
  cleanSampleCount: number;
  completedCount: number;
  contaminatedCount: number;
  /** Clean-run mean per phase (ms). */
  meanPhasesMs: RunPhaseDurationsMs;
  /** Clean-run median per phase (ms). */
  medianPhasesMs: RunPhaseDurationsMs;
  /** Clean-run mean total duration (ms). */
  meanDurationMs: number;
  /** Clean-run median total duration (ms). */
  medianDurationMs: number;
  /** Fraction of completed runs finishing within turnsPlanned (0..1). */
  actual3TRate: number;
  /** Fraction of runs with no manual takeover, failure, or contamination (0..1). */
  unattendedRate: number;
  /** Average support refreshes per run across clean runs. */
  avgSupportRefreshes: number;
  /** Average support scrolls per run across clean runs. */
  avgSupportScrolls: number;
  /** Expected extra follow-up time per clean run (ms). */
  avgFollowupExtraMs: number;
  /** Recent chronological points (newest last) for sparkline/trend display. */
  trend: RunTelemetryTrendPoint[];
}

// ============================================================================
// 2. Support Pool Liquidity Profiler (Zero PII, Adaptive Cache Detection)
// ============================================================================

/**
 * Strictly anonymous discrete bucket of one visible support candidate row.
 * Never contains friend name, game UID, raw OCR strings, or screenshot paths.
 */
export interface AnonymousSupportRow {
  classTab: TelemetrySupportClassTab;
  servantId: number | null;
  formId: string | null;
  ceId: number | null;
  ceMlb: boolean | null;
  slot3CeId?: number | null;
  slot3CeMlb?: boolean | null;
  /** 1..5 or null if unreadable. */
  npBucket: number | null;
  /** 3-bit bitmask: bit 0 = S1==10, bit 1 = S2==10, bit 2 = S3==10. Null if unreadable. */
  skill10Mask: number | null;
  /** True when Append Skill 2 (Mana Loading) == 10. Null if append tab was not inspected. */
  append2Ten: boolean | null;
  /** Bucketed class score lower tier (e.g., 0, 500, 1000, 1500, 2000) or null. */
  classBoardBucket: number | null;
  /** Bucketed grand score lower tier (e.g., 0, 500, 1000, 1500, 2000) or null. */
  grandBoardBucket: number | null;
  /** Compact anonymous row hash used only for intra-refresh deduplication. */
  rowDigest?: string;
}

export interface SupportLiquidityTabSnapshot {
  classTab: TelemetrySupportClassTab;
  /** Refresh attempt index inside this support selection session (0 = initial view). */
  refreshAttempt: number;
  /** In-memory SHA-256 digest of ordered anonymous visible rows on this tab. */
  listSnapshotDigest: string;
  /** Ordered digests of top visible rows for partial-overlap cached-reuse detection. */
  topRowDigests: string[];
  rows: AnonymousSupportRow[];
}

export interface SupportLiquiditySnapshotEvent {
  schemaVersion: 1;
  profileId: string;
  server: TelemetryServer;
  observedAt: number;
  refreshesUsed: number;
  scrollsPerformed: number;
  /** True when a forced server reset popup ("support not found / expired") occurred. */
  forcedResetPopup?: boolean;
  /** Duration spent waiting/scanning in ms (optional). */
  scanDurationMs?: number;
  tabSnapshots: SupportLiquidityTabSnapshot[];
}

/**
 * Aggregated anonymous bucket counts under one `(server, profileId, classTab)` pool.
 */
export interface SupportLiquidityBucketState {
  bucketKey: string;
  sample: Omit<AnonymousSupportRow, 'classTab' | 'rowDigest'>;
  /** Number of independent draws where at least one row matched this bucket (30d long window). */
  longWindowHits: number;
  /** EWMA decayed hit weight (recent 7d / 50-draw window, 3-day half-life). */
  recentEwmaHits: number;
  lastSeenAt: number;
}

export interface SupportLiquidityDrawRecord {
  observedAt: number;
  drawKind: SupportDrawKind;
  /** Distinct anonymous bucket keys seen in this independent draw. */
  matchedBucketKeys: string[];
  /** Distinct anonymous rows (deduplicated) for arbitrary multi-constraint evaluation. */
  rows: Omit<AnonymousSupportRow, 'classTab' | 'rowDigest'>[];
}

export interface SupportLiquidityTabPool {
  classTab: TelemetrySupportClassTab;
  /** Total independent draws observed across lifetime of active windows (long 30d window). */
  totalIndependentDraws: number;
  /** Total cached-reuse visits observed (never added to totalIndependentDraws). */
  totalCachedReuses: number;
  /** Forced reset popup events (e.g., cached support expired). */
  forcedResetCount: number;
  /** EWMA decayed total draw denominator (3-day half-life). */
  recentEwmaDraws: number;
  /** Timestamp of last EWMA decay update (epoch ms). */
  lastEwmaUpdatedAt: number;
  /** Last observed anonymous list digest for adaptive cached_reuse detection. */
  lastListSnapshotDigest: string | null;
  /** Last observed top row anonymous digests for overlap scoring. */
  lastTopRowDigests: string[];
  /** Current unbroken streak of runs using the same cached list (>= 1 once initialized). */
  currentReuseStreak: number;
  /** Completed reuse streaks count used to maintain average L_reuse. */
  completedReuseStreaks: number;
  /** Running average consecutive runs per independent list draw (L_reuse >= 1). */
  avgReuseStreak: number;
  /** Average single-scan duration in ms (optional telemetry calibration). */
  avgScanDurationMs: number;
  /** Rolling history of independent draws (capped to recent 50 draws + 30d window). */
  recentDraws: SupportLiquidityDrawRecord[];
  /** Bucket index for quick inspection and summary stats. */
  buckets: Record<string, SupportLiquidityBucketState>;
}

export interface SupportLiquidityProfile {
  schemaVersion: 1;
  updatedAt: number;
  /** Keyed by `${server}::${profileId}::${classTab}`. */
  pools: Record<string, SupportLiquidityTabPool>;
}

export interface SupportScarcityEstimate {
  status: 'ready' | 'insufficient_samples';
  /** Number of independent list draws backing this estimate (never includes cached_reuse). */
  independentDraws: number;
  /** Minimum independent draws required before emitting a hit rate (15). */
  minRequiredDraws: number;
  /** Estimated single-refresh hit probability p(C) in [0, 1], null when insufficient_samples. */
  hitRate: number | null;
  /** Expected cold-start refreshes E[refresh_find] = min(maxRefreshes, (1-p)/p), null if insufficient. */
  coldStartRefreshes: number | null;
  /** Observed average consecutive runs per list draw L_reuse (>= 1). */
  reuseStreakAvg: number;
  /** Amortized refreshes per run E[refresh_find] / L_reuse, null if insufficient. */
  amortizedRefreshesPerRun: number | null;
  /** Estimated amortized support search cost per run in seconds, null if insufficient. */
  amortizedSupportCostSec: number | null;
  /** True when L_reuse > 1.15 (cached support reuse detected automatically). */
  cachedReuseDetected: boolean;
  windowUsed: 'recent_7d_ewma' | 'long_30d';
  /** Tabs consulted when forming this estimate. */
  tabsEvaluated: TelemetrySupportClassTab[];
}

export type SupportRelaxationDimension =
  | 'minNpLevel'
  | 'ceMlb'
  | 'ceCandidate'
  | 'activeSkills'
  | 'append2'
  | 'classScore'
  | 'grandScore'
  | 'alsoCheckAll'
  | 'alsoCheckMix'
  | 'formId';

export interface SupportRelaxationSuggestion {
  dimension: SupportRelaxationDimension;
  /** i18n key under `fgaa:telemetry.liquidity.relax.*`. */
  labelKey: string;
  fromValue: string | number | boolean | null;
  toValue: string | number | boolean | null;
  newHitRate: number;
  /** Absolute probability gain (newHitRate - baselineHitRate). */
  hitRateLift: number;
  /** Amortized time saved per run in seconds (positive = faster). */
  savedSecPerRun: number;
  /** Non-destructive partial criteria patch the user may optionally apply. */
  patch: Partial<ExtendedSupportCriteria>;
}

// ============================================================================
// 3. Time vs. Drop / Bond Pareto Evaluator
// ============================================================================

export interface ParetoBaselineEstimationInput {
  /** Planned turns (typically 3). */
  turnsPlanned?: number;
  /** Total skill activations across all turns. */
  skillCount?: number;
  /** Number of order changes / plugsuit swaps. */
  orderChangeCount?: number;
  /** Total NPs fired across all turns. */
  npCount?: number;
  /** Optional expected support refresh overhead in seconds. */
  expectedRefreshSec?: number;
  /** Optional expected follow-up cleanup time in seconds. */
  expectedFollowupSec?: number;
}

export interface ParetoPlanInput {
  planId: string;
  name: string;
  questId?: string | null;
  server?: TelemetryServer;
  deviceClass?: TelemetryDeviceClass;
  /** AP cost per run (must be > 0, default 40). */
  apCost: number;
  /** Number of event drop/lottery bonus CEs (e.g. 5 or 6). */
  bonusCeCount?: number;
  /** Base expected target drops per run before bonus CEs (default 1). */
  baseDropsPerRun?: number;
  /** Additive bonus multiplier per CE or explicit effective drop multiplier. */
  dropBonusMultiplier?: number;
  /** Expected lottery boxes per run (optional; falls back to drop-derived value if provided). */
  boxesPerRun?: number;
  /** Expected bond points per run (with bond bonus CEs applied). */
  bondPerRun?: number;
  /** Real aggregated telemetry summary for this plan (if available). */
  telemetry?: RunTelemetrySummary | null;
  /** Optional support scarcity estimate to factor amortized refresh cost. */
  supportEstimate?: SupportScarcityEstimate | null;
  /** Fallback structural parameters when no real telemetry exists. */
  estimation?: ParetoBaselineEstimationInput;
  /** Optional baseline unattended rate when in estimated mode (default 0.95). */
  estimatedUnattendedRate?: number;
}

export interface ParetoSprintProjection {
  hours: number;
  expectedRuns: number;
  expectedBoxes: number;
  expectedDrops: number;
  expectedBond: number;
}

export interface ParetoPlanEvaluation {
  planId: string;
  name: string;
  dataSource: 'telemetry' | 'estimated';
  sampleCount: number;
  deviceClass: TelemetryDeviceClass;
  /** Core average duration per run excluding incremental refresh/followup adjustments (sec). */
  avgDurationSec: number;
  /** Amortized support search/refresh overhead per run (sec). */
  amortizedRefreshSec: number;
  /** Expected follow-up cleanup duration per run (sec). */
  followupExpectedSec: number;
  /** Total effective wall-clock duration per run (sec). */
  effectiveDurationSec: number;
  /** Expected drops per AP (Drop / AP). */
  dropPerAp: number;
  /** Expected runs per hour (3600 / effectiveDurationSec). */
  runsPerHour: number;
  /** Expected lottery boxes per hour. */
  boxesPerHour: number;
  /** Expected bond points per hour. */
  bondPerHour: number;
  /** Unattended completion stability rate in [0, 1]. */
  unattendedRate: number;
  /** True when no other candidate dominates this plan on all 3 Pareto axes. */
  isParetoFrontier: boolean;
  /** Plan IDs that strictly dominate this plan. */
  dominatedByIds: string[];
  /** Highlight tags for quick decision badges. */
  highlights: Array<'best_drop_per_ap' | 'best_runs_per_hour' | 'best_boxes_per_hour' | 'best_unattended'>;
  sprintProjection: ParetoSprintProjection;
}

export interface ParetoComparisonResult {
  sprintHours: number;
  evaluations: ParetoPlanEvaluation[];
  frontierIds: string[];
  dominatedIds: string[];
  bestByDropPerApId: string | null;
  bestByThroughputId: string | null;
  bestByUnattendedId: string | null;
}

// ============================================================================
// 4. Storage Stats & P4-6 Sanitized UGC Summary
// ============================================================================

export interface TelemetryStorageStats {
  runCount: number;
  rollupCount: number;
  independentDrawCount: number;
  runsBytes: number;
  liquidityBytes: number;
  lastUpdatedAt: number | null;
}

export interface TelemetryQueryResult {
  runs: RunBreakdownRecord[];
  rollups: MonthlyRunRollup[];
  stats: TelemetryStorageStats;
}

/**
 * Strictly sanitized aggregate telemetry badge exported for Phase 4 P4-6 UGC.
 * Contains ZERO runId, profileId, timestamps, friend names, or local paths.
 */
export interface UgcTelemetrySummary {
  runsCompleted: number;
  actual3TRate: number;
  medianDurationSec: number;
  avgSupportRefreshes: number;
  deviceClass: TelemetryDeviceClass;
  server: TelemetryServer;
}
