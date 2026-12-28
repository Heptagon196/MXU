import { invoke, isTauri } from '@tauri-apps/api/core';
import type {
  MonthlyRunRollup,
  RunBreakdownRecord,
  RunPhaseDurationsMs,
  RunTelemetryFilter,
  SupportLiquidityProfile,
  TelemetryClearScope,
  TelemetryQueryResult,
  TelemetryStorageStats,
} from './types';

const LS_RUNS_KEY = 'fgaa.telemetry.runs.v1';
const LS_ROLLUPS_KEY = 'fgaa.telemetry.rollups.v1';
const LS_LIQUIDITY_KEY = 'fgaa.telemetry.liquidity.v1';

const DEFAULT_RETENTION_DAYS = 180;
const DEFAULT_MAX_RUN_LINES = 20_000;

const FORBIDDEN_PII_KEYS = new Set([
  'friendname',
  'friend_name',
  'friendnames',
  'friend_names',
  'uid',
  'playeruid',
  'player_uid',
  'rawocrtexts',
  'raw_ocr_texts',
  'screenshotpath',
  'screenshot_path',
  'imagepath',
  'image_path',
]);

function containsLocalPath(text: string): boolean {
  if (/[A-Za-z]:[\\/]/.test(text)) return true;
  const lower = text.toLowerCase();
  return (
    lower.includes('/users/') ||
    lower.includes('/home/') ||
    lower.includes('/data/user/') ||
    lower.includes('/data/data/') ||
    lower.includes('/storage/emulated/') ||
    lower.includes('file:///')
  );
}

/**
 * Verifies that an outgoing or stored telemetry payload contains zero PII keys or local paths.
 * Throws if a violation is detected.
 */
export function assertNoTelemetryPii(value: unknown, depth = 0): void {
  if (depth > 24) {
    throw new Error('TELEMETRY_PII_GUARD: JSON nesting too deep');
  }
  if (typeof value === 'string') {
    if (containsLocalPath(value)) {
      throw new Error('TELEMETRY_PII_REJECTED: local filesystem path is not permitted');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoTelemetryPii(item, depth + 1);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PII_KEYS.has(k.toLowerCase())) {
        throw new Error(`TELEMETRY_PII_REJECTED: forbidden field '${k}' is not permitted`);
      }
      assertNoTelemetryPii(v, depth + 1);
    }
  }
}

export interface TelemetryPersistenceAdapter {
  appendRun(record: RunBreakdownRecord): Promise<void>;
  queryRuns(filter?: RunTelemetryFilter): Promise<TelemetryQueryResult>;
  loadLiquidity(): Promise<SupportLiquidityProfile | null>;
  saveLiquidity(profile: SupportLiquidityProfile): Promise<void>;
  getStorageStats(): Promise<TelemetryStorageStats>;
  clear(scope: TelemetryClearScope): Promise<TelemetryStorageStats>;
}

function phaseTotalMs(p: RunPhaseDurationsMs): number {
  return (
    p.navigation +
    p.supportSearch +
    p.skillPhase +
    p.attackAndNp +
    p.followupExtra +
    p.settlement
  );
}

function monthKeyUtc(epochMs: number): string {
  const d = new Date(epochMs);
  if (!Number.isFinite(d.getTime())) return '1970-01';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function mergeRollups(
  existing: MonthlyRunRollup[],
  archived: RunBreakdownRecord[],
): MonthlyRunRollup[] {
  const map = new Map<string, MonthlyRunRollup>();
  for (const r of existing) {
    const key = `${r.month}|${r.server}|${r.deviceClass}|${r.questId}|${r.planFingerprint}`;
    map.set(key, structuredClone(r));
  }

  for (const rec of archived) {
    const month = monthKeyUtc(rec.startedAt);
    const key = `${month}|${rec.server}|${rec.deviceClass}|${rec.questId}|${rec.planFingerprint}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        schemaVersion: 1,
        month,
        server: rec.server,
        deviceClass: rec.deviceClass,
        questId: rec.questId,
        planId: rec.planId,
        planFingerprint: rec.planFingerprint,
        totalRuns: 0,
        cleanRuns: 0,
        completedRuns: 0,
        contaminatedRuns: 0,
        plannedTurnRuns: 0,
        totalSupportRefreshes: 0,
        totalSupportScrolls: 0,
        cleanPhaseTotalsMs: {
          navigation: 0,
          supportSearch: 0,
          skillPhase: 0,
          attackAndNp: 0,
          followupExtra: 0,
          settlement: 0,
        },
        cleanTotalDurationMs: 0,
        totalTurnsActual: 0,
        totalTurnsPlanned: 0,
      };
      map.set(key, entry);
    }

    const isContaminated = Boolean(rec.contaminated) || rec.outcome === 'manual_takeover';
    const isCompleted = rec.outcome === 'completed' || rec.outcome === 'fallback_followup';
    entry.totalRuns += 1;
    if (isCompleted) {
      entry.completedRuns += 1;
      if (rec.turnsPlanned > 0 && rec.turnsActual <= rec.turnsPlanned) {
        entry.plannedTurnRuns += 1;
      }
    }
    if (isContaminated) {
      entry.contaminatedRuns += 1;
    } else {
      entry.cleanRuns += 1;
      entry.cleanPhaseTotalsMs.navigation += rec.phasesMs.navigation;
      entry.cleanPhaseTotalsMs.supportSearch += rec.phasesMs.supportSearch;
      entry.cleanPhaseTotalsMs.skillPhase += rec.phasesMs.skillPhase;
      entry.cleanPhaseTotalsMs.attackAndNp += rec.phasesMs.attackAndNp;
      entry.cleanPhaseTotalsMs.followupExtra += rec.phasesMs.followupExtra;
      entry.cleanPhaseTotalsMs.settlement += rec.phasesMs.settlement;
      entry.cleanTotalDurationMs += phaseTotalMs(rec.phasesMs);
    }
    entry.totalSupportRefreshes += rec.supportRefreshCount;
    entry.totalSupportScrolls += rec.supportScrollCount;
    entry.totalTurnsActual += rec.turnsActual;
    entry.totalTurnsPlanned += rec.turnsPlanned;
    if (rec.dropsObserved) {
      entry.dropsObserved = entry.dropsObserved ?? {};
      for (const [itemId, count] of Object.entries(rec.dropsObserved)) {
        entry.dropsObserved[itemId] = (entry.dropsObserved[itemId] ?? 0) + count;
      }
    }
  }

  return [...map.values()].sort((a, b) => a.month.localeCompare(b.month));
}

function compactRuns(
  runs: RunBreakdownRecord[],
  rollups: MonthlyRunRollup[],
  nowMs: number,
  retentionDays = DEFAULT_RETENTION_DAYS,
  maxLines = DEFAULT_MAX_RUN_LINES,
): { runs: RunBreakdownRecord[]; rollups: MonthlyRunRollup[] } {
  const cutoffMs = nowMs - retentionDays * 86_400_000;
  const sorted = [...runs].sort((a, b) => a.startedAt - b.startedAt);
  const archived: RunBreakdownRecord[] = [];
  const retained: RunBreakdownRecord[] = [];
  for (const r of sorted) {
    if (r.startedAt < cutoffMs) {
      archived.push(r);
    } else {
      retained.push(r);
    }
  }
  if (retained.length > maxLines) {
    const overflow = retained.length - maxLines;
    archived.push(...retained.splice(0, overflow));
  }
  return {
    runs: retained,
    rollups: archived.length > 0 ? mergeRollups(rollups, archived) : rollups,
  };
}

function filterRunsAndRollups(
  runs: RunBreakdownRecord[],
  rollups: MonthlyRunRollup[],
  stats: TelemetryStorageStats,
  filter?: RunTelemetryFilter,
): TelemetryQueryResult {
  const f = filter ?? {};
  let filteredRuns = runs.filter((r) => {
    if (f.profileId && r.profileId !== f.profileId) return false;
    if (f.server && r.server !== f.server) return false;
    if (f.deviceClass && r.deviceClass !== f.deviceClass) return false;
    if (f.questId && r.questId !== f.questId) return false;
    if (f.planId && r.planId !== f.planId) return false;
    if (f.planFingerprint && r.planFingerprint !== f.planFingerprint) return false;
    if (f.sinceMs !== undefined && r.startedAt < f.sinceMs) return false;
    if (f.untilMs !== undefined && r.startedAt > f.untilMs) return false;
    return true;
  });
  if (f.limit !== undefined && filteredRuns.length > f.limit) {
    filteredRuns = filteredRuns.slice(filteredRuns.length - f.limit);
  }
  const filteredRollups = rollups.filter((r) => {
    if (f.server && r.server !== f.server) return false;
    if (f.deviceClass && r.deviceClass !== f.deviceClass) return false;
    if (f.questId && r.questId !== f.questId) return false;
    if (f.planId && r.planId !== f.planId) return false;
    if (f.planFingerprint && r.planFingerprint !== f.planFingerprint) return false;
    return true;
  });
  return { runs: filteredRuns, rollups: filteredRollups, stats };
}

function computeStatsFromMemory(
  runs: RunBreakdownRecord[],
  rollups: MonthlyRunRollup[],
  liquidity: SupportLiquidityProfile | null,
): TelemetryStorageStats {
  const runsJsonl = runs.map((r) => JSON.stringify(r)).join('\n');
  const rollupsJson = rollups.length > 0 ? JSON.stringify(rollups) : '';
  const liqJson = liquidity ? JSON.stringify(liquidity) : '';
  let independentDrawCount = 0;
  let lastUpdatedAt: number | null =
    runs.length > 0 ? Math.max(...runs.map((r) => r.startedAt)) : null;
  if (liquidity) {
    lastUpdatedAt =
      lastUpdatedAt === null ? liquidity.updatedAt : Math.max(lastUpdatedAt, liquidity.updatedAt);
    for (const pool of Object.values(liquidity.pools)) {
      independentDrawCount += pool.totalIndependentDraws;
    }
  }
  return {
    runCount: runs.length,
    rollupCount: rollups.length,
    independentDrawCount,
    runsBytes: runsJsonl.length + rollupsJson.length,
    liquidityBytes: liqJson.length,
    lastUpdatedAt,
  };
}

/** Deterministic in-memory persistence adapter for Node tests and headless runs. */
export class InMemoryTelemetryAdapter implements TelemetryPersistenceAdapter {
  private runs: RunBreakdownRecord[] = [];
  private rollups: MonthlyRunRollup[] = [];
  private liquidity: SupportLiquidityProfile | null = null;
  private readonly retentionDays: number;
  private readonly maxLines: number;
  private readonly nowFn: () => number;

  constructor(options?: { retentionDays?: number; maxLines?: number; now?: () => number }) {
    this.retentionDays = options?.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.maxLines = options?.maxLines ?? DEFAULT_MAX_RUN_LINES;
    this.nowFn = options?.now ?? Date.now;
  }

  async appendRun(record: RunBreakdownRecord): Promise<void> {
    assertNoTelemetryPii(record);
    this.runs.push(structuredClone(record));
    const compacted = compactRuns(
      this.runs,
      this.rollups,
      this.nowFn(),
      this.retentionDays,
      this.maxLines,
    );
    this.runs = compacted.runs;
    this.rollups = compacted.rollups;
  }

  async queryRuns(filter?: RunTelemetryFilter): Promise<TelemetryQueryResult> {
    const stats = computeStatsFromMemory(this.runs, this.rollups, this.liquidity);
    return filterRunsAndRollups(
      structuredClone(this.runs),
      structuredClone(this.rollups),
      stats,
      filter,
    );
  }

  async loadLiquidity(): Promise<SupportLiquidityProfile | null> {
    return this.liquidity ? structuredClone(this.liquidity) : null;
  }

  async saveLiquidity(profile: SupportLiquidityProfile): Promise<void> {
    assertNoTelemetryPii(profile);
    this.liquidity = structuredClone(profile);
  }

  async getStorageStats(): Promise<TelemetryStorageStats> {
    return computeStatsFromMemory(this.runs, this.rollups, this.liquidity);
  }

  async clear(scope: TelemetryClearScope): Promise<TelemetryStorageStats> {
    if (scope === 'runs' || scope === 'all') {
      this.runs = [];
      this.rollups = [];
    }
    if (scope === 'liquidity' || scope === 'all') {
      this.liquidity = null;
    }
    return this.getStorageStats();
  }
}

/** Browser-only localStorage fallback when running outside Tauri host. */
export class LocalStorageTelemetryAdapter implements TelemetryPersistenceAdapter {
  private readRuns(): RunBreakdownRecord[] {
    try {
      const raw = localStorage.getItem(LS_RUNS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as RunBreakdownRecord[]) : [];
    } catch {
      return [];
    }
  }

  private readRollups(): MonthlyRunRollup[] {
    try {
      const raw = localStorage.getItem(LS_ROLLUPS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as MonthlyRunRollup[]) : [];
    } catch {
      return [];
    }
  }

  private readLiquidity(): SupportLiquidityProfile | null {
    try {
      const raw = localStorage.getItem(LS_LIQUIDITY_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as SupportLiquidityProfile) : null;
    } catch {
      return null;
    }
  }

  async appendRun(record: RunBreakdownRecord): Promise<void> {
    assertNoTelemetryPii(record);
    const runs = this.readRuns();
    const rollups = this.readRollups();
    runs.push(record);
    const compacted = compactRuns(runs, rollups, Date.now());
    localStorage.setItem(LS_RUNS_KEY, JSON.stringify(compacted.runs));
    localStorage.setItem(LS_ROLLUPS_KEY, JSON.stringify(compacted.rollups));
  }

  async queryRuns(filter?: RunTelemetryFilter): Promise<TelemetryQueryResult> {
    const runs = this.readRuns();
    const rollups = this.readRollups();
    const liq = this.readLiquidity();
    const stats = computeStatsFromMemory(runs, rollups, liq);
    return filterRunsAndRollups(runs, rollups, stats, filter);
  }

  async loadLiquidity(): Promise<SupportLiquidityProfile | null> {
    return this.readLiquidity();
  }

  async saveLiquidity(profile: SupportLiquidityProfile): Promise<void> {
    assertNoTelemetryPii(profile);
    localStorage.setItem(LS_LIQUIDITY_KEY, JSON.stringify(profile));
  }

  async getStorageStats(): Promise<TelemetryStorageStats> {
    return computeStatsFromMemory(this.readRuns(), this.readRollups(), this.readLiquidity());
  }

  async clear(scope: TelemetryClearScope): Promise<TelemetryStorageStats> {
    if (scope === 'runs' || scope === 'all') {
      localStorage.removeItem(LS_RUNS_KEY);
      localStorage.removeItem(LS_ROLLUPS_KEY);
    }
    if (scope === 'liquidity' || scope === 'all') {
      localStorage.removeItem(LS_LIQUIDITY_KEY);
    }
    return this.getStorageStats();
  }
}

/** Native Tauri IPC adapter backed by Rust `fgaa_telemetry_store.rs`. */
export class TauriTelemetryAdapter implements TelemetryPersistenceAdapter {
  async appendRun(record: RunBreakdownRecord): Promise<void> {
    assertNoTelemetryPii(record);
    await invoke<void>('fgaa_telemetry_append_run', {
      recordJson: JSON.stringify(record),
    });
  }

  async queryRuns(filter?: RunTelemetryFilter): Promise<TelemetryQueryResult> {
    return invoke<TelemetryQueryResult>('fgaa_telemetry_query_runs', {
      filter: filter ?? null,
    });
  }

  async loadLiquidity(): Promise<SupportLiquidityProfile | null> {
    const raw = await invoke<string | null>('fgaa_telemetry_load_liquidity');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as SupportLiquidityProfile;
      if (parsed && parsed.schemaVersion === 1 && parsed.pools) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  async saveLiquidity(profile: SupportLiquidityProfile): Promise<void> {
    assertNoTelemetryPii(profile);
    await invoke<void>('fgaa_telemetry_save_liquidity', {
      payloadJson: JSON.stringify(profile),
    });
  }

  async getStorageStats(): Promise<TelemetryStorageStats> {
    return invoke<TelemetryStorageStats>('fgaa_telemetry_get_storage_stats');
  }

  async clear(scope: TelemetryClearScope): Promise<TelemetryStorageStats> {
    return invoke<TelemetryStorageStats>('fgaa_telemetry_clear', { scope });
  }
}

export function createDefaultTelemetryAdapter(): TelemetryPersistenceAdapter {
  if (typeof window !== 'undefined' && isTauri()) {
    return new TauriTelemetryAdapter();
  }
  if (typeof localStorage !== 'undefined') {
    return new LocalStorageTelemetryAdapter();
  }
  return new InMemoryTelemetryAdapter();
}
