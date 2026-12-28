import type { ExtendedSupportCriteria } from '../partyEditorConfig';
import {
  computeRelaxationSuggestions,
  createEmptyLiquidityProfile,
  estimateSupportScarcity,
  ingestSupportLiquiditySnapshot,
  type EstimateScarcityOptions,
  type IngestLiquidityResult,
} from './liquidityEstimator';
import {
  createDefaultTelemetryAdapter,
  type TelemetryPersistenceAdapter,
} from './telemetryBridge';
import type {
  MonthlyRunRollup,
  RunBreakdownRecord,
  RunPhaseDurationsMs,
  RunTelemetryFilter,
  RunTelemetrySummary,
  RunTelemetryTrendPoint,
  SupportLiquidityProfile,
  SupportLiquiditySnapshotEvent,
  SupportRelaxationSuggestion,
  SupportScarcityEstimate,
  TelemetryClearScope,
  TelemetryDeviceClass,
  TelemetryQueryResult,
  TelemetryStorageStats,
} from './types';

function emptyPhases(): RunPhaseDurationsMs {
  return {
    navigation: 0,
    supportSearch: 0,
    skillPhase: 0,
    attackAndNp: 0,
    followupExtra: 0,
    settlement: 0,
  };
}

export function totalPhaseDurationMs(phases: RunPhaseDurationsMs): number {
  return (
    phases.navigation +
    phases.supportSearch +
    phases.skillPhase +
    phases.attackAndNp +
    phases.followupExtra +
    phases.settlement
  );
}

function medianNumber(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function meanNumber(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function matchesFilter(record: RunBreakdownRecord, filter?: RunTelemetryFilter): boolean {
  if (!filter) return true;
  if (filter.profileId && record.profileId !== filter.profileId) return false;
  if (filter.server && record.server !== filter.server) return false;
  if (filter.deviceClass && record.deviceClass !== filter.deviceClass) return false;
  if (filter.questId && record.questId !== filter.questId) return false;
  if (filter.planId && record.planId !== filter.planId) return false;
  if (filter.planFingerprint && record.planFingerprint !== filter.planFingerprint) return false;
  if (filter.sinceMs !== undefined && record.startedAt < filter.sinceMs) return false;
  if (filter.untilMs !== undefined && record.startedAt > filter.untilMs) return false;
  return true;
}

const PHASE_KEYS: ReadonlyArray<keyof RunPhaseDurationsMs> = [
  'navigation',
  'supportSearch',
  'skillPhase',
  'attackAndNp',
  'followupExtra',
  'settlement',
];

/**
 * Aggregates raw `RunBreakdownRecord` entries into per-`deviceClass` summaries.
 * - Strictly isolates `windows_emu`, `android_local`, and `android_vdisplay`.
 * - Excludes `contaminated: true` and `manual_takeover` runs from clean mean/median durations,
 *   while preserving them in `sampleCount`, `contaminatedCount`, and `unattendedRate`.
 */
export function summarizeRunTelemetry(
  records: RunBreakdownRecord[],
  filter?: RunTelemetryFilter & { maxTrendPoints?: number },
): RunTelemetrySummary[] {
  const filtered = records
    .filter((r) => matchesFilter(r, filter))
    .sort((a, b) => a.startedAt - b.startedAt);

  const byDevice = new Map<TelemetryDeviceClass, RunBreakdownRecord[]>();
  for (const rec of filtered) {
    const list = byDevice.get(rec.deviceClass);
    if (list) list.push(rec);
    else byDevice.set(rec.deviceClass, [rec]);
  }

  const maxTrend = filter?.maxTrendPoints ?? 30;
  const summaries: RunTelemetrySummary[] = [];

  for (const [deviceClass, group] of byDevice.entries()) {
    const sampleCount = group.length;
    const cleanRuns: RunBreakdownRecord[] = [];
    let contaminatedCount = 0;
    let completedCount = 0;
    let plannedTurnCompletedCount = 0;
    let unattendedCount = 0;

    for (const r of group) {
      const isContaminated = Boolean(r.contaminated) || r.outcome === 'manual_takeover';
      const isCompleted = r.outcome === 'completed' || r.outcome === 'fallback_followup';
      if (isContaminated) {
        contaminatedCount += 1;
      } else {
        cleanRuns.push(r);
      }
      if (isCompleted) {
        completedCount += 1;
        if (r.turnsPlanned > 0 && r.turnsActual <= r.turnsPlanned) {
          plannedTurnCompletedCount += 1;
        }
      }
      if (!isContaminated && isCompleted) {
        unattendedCount += 1;
      }
    }

    const meanPhasesMs = emptyPhases();
    const medianPhasesMs = emptyPhases();
    for (const key of PHASE_KEYS) {
      const vals = cleanRuns.map((r) => Math.max(0, r.phasesMs[key]));
      meanPhasesMs[key] = Math.round(meanNumber(vals));
      medianPhasesMs[key] = Math.round(medianNumber(vals));
    }

    const cleanTotals = cleanRuns.map((r) => totalPhaseDurationMs(r.phasesMs));
    const meanDurationMs = Math.round(meanNumber(cleanTotals));
    const medianDurationMs = Math.round(medianNumber(cleanTotals));
    const avgSupportRefreshes = meanNumber(cleanRuns.map((r) => r.supportRefreshCount));
    const avgSupportScrolls = meanNumber(cleanRuns.map((r) => r.supportScrollCount));
    const avgFollowupExtraMs = Math.round(
      meanNumber(cleanRuns.map((r) => Math.max(0, r.phasesMs.followupExtra))),
    );

    const trend: RunTelemetryTrendPoint[] = group.slice(-maxTrend).map((r) => ({
      startedAt: r.startedAt,
      runId: r.runId,
      totalDurationMs: totalPhaseDurationMs(r.phasesMs),
      phasesMs: { ...r.phasesMs },
      turnsActual: r.turnsActual,
      supportRefreshCount: r.supportRefreshCount,
      contaminated: Boolean(r.contaminated) || r.outcome === 'manual_takeover',
      outcome: r.outcome,
    }));

    const distinctServers = new Set(group.map((r) => r.server));
    const distinctPlans = new Set(group.map((r) => r.planId));
    const distinctQuests = new Set(group.map((r) => r.questId));

    summaries.push({
      deviceClass,
      server: filter?.server ?? (distinctServers.size === 1 ? [...distinctServers][0] : null),
      planId: filter?.planId ?? (distinctPlans.size === 1 ? [...distinctPlans][0] : null),
      questId: filter?.questId ?? (distinctQuests.size === 1 ? [...distinctQuests][0] : null),
      sampleCount,
      cleanSampleCount: cleanRuns.length,
      completedCount,
      contaminatedCount,
      meanPhasesMs,
      medianPhasesMs,
      meanDurationMs,
      medianDurationMs,
      actual3TRate: completedCount > 0 ? plannedTurnCompletedCount / completedCount : 0,
      unattendedRate: sampleCount > 0 ? unattendedCount / sampleCount : 0,
      avgSupportRefreshes,
      avgSupportScrolls,
      avgFollowupExtraMs,
      trend,
    });
  }

  summaries.sort((a, b) => b.sampleCount - a.sampleCount);
  return summaries;
}

export function summarizeSingleDeviceTelemetry(
  records: RunBreakdownRecord[],
  filter?: RunTelemetryFilter & { maxTrendPoints?: number },
): RunTelemetrySummary | null {
  const summaries = summarizeRunTelemetry(records, filter);
  return summaries[0] ?? null;
}

type StoreListener = () => void;

export const DEFAULT_MAX_IN_MEMORY_RUNS = 500;

export class TelemetryStore {
  private adapter: TelemetryPersistenceAdapter;
  private readonly maxInMemoryRuns: number;
  private runs: RunBreakdownRecord[] = [];
  private knownRunIds = new Set<string>();
  private rollups: MonthlyRunRollup[] = [];
  private liquidity: SupportLiquidityProfile = createEmptyLiquidityProfile();
  private stats: TelemetryStorageStats = {
    runCount: 0,
    rollupCount: 0,
    independentDrawCount: 0,
    runsBytes: 0,
    liquidityBytes: 0,
    lastUpdatedAt: null,
  };
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private listeners = new Set<StoreListener>();

  constructor(
    adapter?: TelemetryPersistenceAdapter,
    options?: { maxInMemoryRuns?: number },
  ) {
    this.adapter = adapter ?? createDefaultTelemetryAdapter();
    this.maxInMemoryRuns = Math.max(
      1,
      Math.floor(options?.maxInMemoryRuns ?? DEFAULT_MAX_IN_MEMORY_RUNS),
    );
  }

  getInMemoryRunLimit(): number {
    return this.maxInMemoryRuns;
  }

  private setInMemoryRuns(runs: RunBreakdownRecord[]): void {
    const trimmed =
      runs.length > this.maxInMemoryRuns
        ? runs.slice(runs.length - this.maxInMemoryRuns)
        : runs;
    this.runs = trimmed;
    this.knownRunIds = new Set(trimmed.map((r) => r.runId));
  }

  setAdapter(adapter: TelemetryPersistenceAdapter): void {
    this.adapter = adapter;
    this.hydrated = false;
    this.hydratePromise = null;
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Never allow a UI subscriber error to break telemetry persistence.
      }
    }
  }

  async hydrate(force = false): Promise<void> {
    if (this.hydrated && !force) return;
    if (this.hydratePromise && !force) return this.hydratePromise;

    this.hydratePromise = (async () => {
      const [queried, loadedLiquidity] = await Promise.all([
        this.adapter.queryRuns({ limit: this.maxInMemoryRuns }),
        this.adapter.loadLiquidity(),
      ]);
      this.setInMemoryRuns(queried.runs);
      this.rollups = queried.rollups;
      this.stats = queried.stats;
      this.liquidity = loadedLiquidity ?? createEmptyLiquidityProfile();
      this.hydrated = true;
      this.notify();
    })().finally(() => {
      this.hydratePromise = null;
    });

    return this.hydratePromise;
  }

  async recordRun(record: RunBreakdownRecord): Promise<void> {
    // Idempotent dedupe by runId against the active in-memory window.
    if (this.knownRunIds.has(record.runId)) {
      return;
    }
    await this.adapter.appendRun(record);
    this.setInMemoryRuns([...this.runs, structuredClone(record)]);
    this.stats = await this.adapter.getStorageStats();
    this.notify();
  }

  async ingestLiquiditySnapshot(
    event: SupportLiquiditySnapshotEvent,
  ): Promise<IngestLiquidityResult> {
    if (!this.hydrated) {
      await this.hydrate();
    }
    const result = ingestSupportLiquiditySnapshot(this.liquidity, event);
    this.liquidity = result.profile;
    await this.adapter.saveLiquidity(this.liquidity);
    this.stats = await this.adapter.getStorageStats();
    this.notify();
    return result;
  }

  async queryRuns(filter?: RunTelemetryFilter): Promise<TelemetryQueryResult> {
    const res = await this.adapter.queryRuns(filter);
    if (!filter) {
      this.setInMemoryRuns(res.runs);
      this.rollups = res.rollups;
      this.stats = res.stats;
      this.hydrated = true;
    }
    return res;
  }

  getRuns(filter?: RunTelemetryFilter): RunBreakdownRecord[] {
    if (!filter) return this.runs;
    let list = this.runs.filter((r) => matchesFilter(r, filter));
    if (filter.limit !== undefined && list.length > filter.limit) {
      list = list.slice(list.length - filter.limit);
    }
    return list;
  }

  getRollups(): MonthlyRunRollup[] {
    return this.rollups;
  }

  getSummaries(filter?: RunTelemetryFilter & { maxTrendPoints?: number }): RunTelemetrySummary[] {
    return summarizeRunTelemetry(this.runs, filter);
  }

  getLiquidityProfile(): SupportLiquidityProfile {
    return this.liquidity;
  }

  estimateScarcity(
    criteria: ExtendedSupportCriteria,
    options: EstimateScarcityOptions,
  ): SupportScarcityEstimate {
    return estimateSupportScarcity(this.liquidity, criteria, options);
  }

  getRelaxationSuggestions(
    criteria: ExtendedSupportCriteria,
    options: EstimateScarcityOptions,
  ): SupportRelaxationSuggestion[] {
    return computeRelaxationSuggestions(this.liquidity, criteria, options);
  }

  getCachedStorageStats(): TelemetryStorageStats {
    return this.stats;
  }

  async getStorageStats(): Promise<TelemetryStorageStats> {
    this.stats = await this.adapter.getStorageStats();
    return this.stats;
  }

  async clear(scope: TelemetryClearScope): Promise<TelemetryStorageStats> {
    this.stats = await this.adapter.clear(scope);
    if (scope === 'runs' || scope === 'all') {
      this.runs = [];
      this.knownRunIds.clear();
      this.rollups = [];
    }
    if (scope === 'liquidity' || scope === 'all') {
      this.liquidity = createEmptyLiquidityProfile();
    }
    this.notify();
    return this.stats;
  }
}

export const sharedTelemetryStore = new TelemetryStore();
