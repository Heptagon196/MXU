import type { RuntimeRun } from '../runtimeEvents';
import {
  toRouteCapabilityInfo,
  type NavCatalogEntryStatus,
  type NavVerificationTier,
  type NavigationCatalogSnapshot,
} from '../navigation/types';
import {
  summarizeRunTelemetry,
  type TelemetryStore,
} from '../telemetry/telemetryStore';
import type {
  RunBreakdownRecord,
  RunPhaseDurationsMs,
  RunTelemetryFilter,
  TelemetryDeviceClass,
  TelemetryServer,
} from '../telemetry/types';
import type { PlannerDataset } from './plannerTools';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';
import type { AiRegion, ProfileScope } from './types';
import { tai } from './aiLocaleText';

/**
 * Verified mapped navigation routes shipped in `resources/navigation/manifest.json` + bindings.
 * Auto-registered on `DailyAutomationManager` initialization so `route.capabilities` and
 * `DailyAutomationManager.approveBatch` work in production without manual test seeding.
 */
export const DEFAULT_MAPPED_NAVIGATION_ROUTES: readonly RouteCapabilityInfo[] = [
  {
    questKey: 'CN/93000001/3',
    region: 'CN',
    questId: 93000001,
    phase: 3,
    name: '冬木 未确认坐标X-A',
    autoNavSupported: true,
    apCost: 3,
  },
  {
    questKey: 'CN/93000003/3',
    region: 'CN',
    questId: 93000003,
    phase: 3,
    name: '冬木 未确认坐标X-C',
    autoNavSupported: true,
    apCost: 4,
  },
  {
    questKey: 'CN/94061636/1',
    region: 'CN',
    questId: 94061636,
    phase: 1,
    name: '迦勒底之门 搜集种火 极级',
    autoNavSupported: true,
    apCost: 40,
  },
  {
    questKey: 'CN/94061640/1',
    region: 'CN',
    questId: 94061640,
    phase: 1,
    name: '迦勒底之门 修炼场 极级',
    autoNavSupported: true,
    apCost: 40,
  },
  {
    questKey: 'CN/94145402/1',
    region: 'CN',
    questId: 94145402,
    phase: 1,
    name: '冠位戴冠战·Saber',
    autoNavSupported: true,
    apCost: 40,
  },
  {
    questKey: 'JP/93000001/3',
    region: 'JP',
    questId: 93000001,
    phase: 3,
    name: '冬木 未確認座標X-A',
    autoNavSupported: true,
    apCost: 3,
  },
  {
    questKey: 'JP/94061636/1',
    region: 'JP',
    questId: 94061636,
    phase: 1,
    name: 'カルデアゲート 種火集め 極級',
    autoNavSupported: true,
    apCost: 40,
  },
];

export interface RouteCapabilityInfo {
  questKey: string; // e.g. "CN/93000001/3"
  region: string;
  questId: number;
  phase: number;
  name: string;
  autoNavSupported: boolean;
  expired?: boolean;
  apCost: number;
  status?: NavCatalogEntryStatus;
  verificationTier?: NavVerificationTier;
  verifiedStarts?: string[];
  winningPackId?: string;
  halfApAllowed?: boolean;
  hasConflict?: boolean;
  note?: string;
}

export interface DailyBatchAuthorization {
  authId: string;
  profileId: string;
  region: string;
  windowStart: string;
  windowEnd: string;
  allowedQuestKeys: string[];
  allowedDraftIds: string[];
  maxRuns: number;
  maxAp: number;
  maxApples: number;
  /** Strictly defaults to false; never auto-expanded. */
  allowSq: boolean;
  targetItemId?: string;
  targetItemCount?: number;
  allowAutoSwitchWithinApproved: boolean;
  /** Per spec: queue batch authorization never grants AI recovery permission. */
  readonly includesAiRecoveryPermission: false;
}

export interface BattleRunLogRecord {
  battleInstanceId: string;
  authId?: string;
  profileId: string;
  region: string;
  questKey: string;
  draftId: string;
  settledAt: string;
  durationMs: number;
  apSpent: number;
  applesUsed: number;
  sqUsed: number;
  drops: Record<string, number>;
  supportMisses: number;
  stopReason: 'completed' | 'target_reached' | 'budget_exhausted' | 'disconnected' | 'user_stopped' | 'error';
}

export interface DailyDispatchDecision {
  allowed: boolean;
  action: 'dispatch' | 'stop_target_reached' | 'stop_budget_exhausted' | 'pause_needs_new_auth' | 'pause_route_unavailable';
  reason: string;
  remainingRuns: number;
  remainingAp: number;
  remainingApples: number;
}

export type RunPhaseKey = keyof RunPhaseDurationsMs;

export interface TelemetryBottleneckSummary {
  phase: RunPhaseKey;
  meanMs: number;
  medianMs: number;
  share: number;
}

export interface DeviceTelemetryReviewBreakdown {
  deviceClass: TelemetryDeviceClass;
  sampleCount: number;
  cleanSampleCount: number;
  completedCount: number;
  contaminatedCount: number;
  meanPhasesMs: RunPhaseDurationsMs;
  medianPhasesMs: RunPhaseDurationsMs;
  meanDurationMs: number;
  medianDurationMs: number;
  topBottleneckPhase: TelemetryBottleneckSummary | null;
  avgSupportRefreshes: number;
  avgSupportScrolls: number;
  avgFollowupExtraMs: number;
  actual3TRate: number;
  unattendedRate: number;
}

export interface TelemetryRunsReviewBreakdown {
  totalRuns: number;
  cleanRuns: number;
  contaminatedCount: number;
  byDeviceClass: DeviceTelemetryReviewBreakdown[];
  primaryDeviceClass: TelemetryDeviceClass | null;
  topBottleneckPhase: TelemetryBottleneckSummary | null;
  avgSupportRefreshes: number;
  actual3TRate: number;
  unattendedRate: number;
}

export interface RunsReviewResult {
  totalRuns: number;
  reconciledAfterSnapshotRuns: number;
  avgDurationMs: number;
  totalDrops: Record<string, number>;
  reconciledDeltaDrops: Record<string, number>;
  observedDropRatePerRun: number | null;
  supportMisses: number;
  estimatedRemainingRuns: number | null;
  estimatedDaysToFinish: number | null;
  dataSource: 'telemetry' | 'legacy_only';
  telemetryBreakdown: TelemetryRunsReviewBreakdown | null;
}

const TELEMETRY_PHASE_KEYS: ReadonlyArray<RunPhaseKey> = [
  'navigation',
  'supportSearch',
  'skillPhase',
  'attackAndNp',
  'followupExtra',
  'settlement',
];

function toTelemetryServer(region: string): TelemetryServer | undefined {
  const upper = region.trim().toUpperCase();
  if (upper === 'EN') return 'NA';
  if (upper === 'CN' || upper === 'JP' || upper === 'NA' || upper === 'TW' || upper === 'KR') {
    return upper;
  }
  return undefined;
}

function extractQuestIdFromKey(questKey?: string): string | undefined {
  if (!questKey) return undefined;
  const trimmed = questKey.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split('/');
  if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
    return parts[1];
  }
  return trimmed;
}

function computeTopBottleneckPhase(
  meanPhasesMs: RunPhaseDurationsMs,
  medianPhasesMs: RunPhaseDurationsMs,
): TelemetryBottleneckSummary | null {
  let totalMean = 0;
  let bestPhase: RunPhaseKey | null = null;
  let bestMean = -1;
  for (const phase of TELEMETRY_PHASE_KEYS) {
    const val = Math.max(0, meanPhasesMs[phase] ?? 0);
    totalMean += val;
    if (val > bestMean) {
      bestMean = val;
      bestPhase = phase;
    }
  }
  if (!bestPhase || totalMean <= 0) return null;
  return {
    phase: bestPhase,
    meanMs: Math.round(bestMean),
    medianMs: Math.round(Math.max(0, medianPhasesMs[bestPhase] ?? 0)),
    share: Math.round((bestMean / totalMean) * 10000) / 10000,
  };
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Host-side daily automation batch controller & settlement reconciler.
 * - Never exceeds approved quests, teams, time window, or AP/apple/SQ budgets.
 * - Disconnect retries never reset consumed budgets.
 * - Deduplicates settlement drops by battleInstanceId and reconciles against snapshot timestamp.
 */
export class DailyAutomationManager {
  private readonly routes = new Map<string, RouteCapabilityInfo>();
  private readonly defaultSeededRouteKeys = new Set<string>();
  private catalogSnapshot: NavigationCatalogSnapshot | null = null;
  private catalogProvider?: () => NavigationCatalogSnapshot | null;
  private readonly authorizations = new Map<string, DailyBatchAuthorization>();
  private readonly settledBattleIds = new Set<string>();
  private readonly runLogs: BattleRunLogRecord[] = [];
  private readonly budgetUsedByAuth = new Map<
    string,
    { runs: number; apSpent: number; applesUsed: number; sqUsed: number; drops: Record<string, number>; retries: number }
  >();
  private telemetryRunsProvider?: (filter?: RunTelemetryFilter) => RunBreakdownRecord[];
  private seq = 0;

  constructor(options?: {
    telemetryStore?: Pick<TelemetryStore, 'getRuns'>;
    telemetryRunsProvider?: (filter?: RunTelemetryFilter) => RunBreakdownRecord[];
    navigationCatalogProvider?: () => NavigationCatalogSnapshot | null;
  }) {
    if (options?.telemetryRunsProvider) {
      this.telemetryRunsProvider = options.telemetryRunsProvider;
    } else if (options?.telemetryStore) {
      const store = options.telemetryStore;
      this.telemetryRunsProvider = (filter) => store.getRuns(filter);
    }
    if (options?.navigationCatalogProvider) {
      this.catalogProvider = options.navigationCatalogProvider;
    }
  }

  attachTelemetryStore(store: Pick<TelemetryStore, 'getRuns'> | null): void {
    this.telemetryRunsProvider = store ? (filter) => store.getRuns(filter) : undefined;
  }

  attachNavigationCatalogProvider(
    provider: (() => NavigationCatalogSnapshot | null) | null,
  ): void {
    this.catalogProvider = provider ?? undefined;
  }

  /**
   * Synchronizes route capabilities from the unified runtime `NavigationCatalogSnapshot`.
   * Once synced, hardcoded `DEFAULT_MAPPED_NAVIGATION_ROUTES` are superseded so disabled,
   * removed, expired, or incompatible packs disappear immediately across UI/AI/runtime.
   */
  syncFromNavigationCatalog(snapshot: NavigationCatalogSnapshot | null): void {
    this.catalogSnapshot = snapshot ? structuredClone(snapshot) : null;
    if (snapshot) {
      for (const key of this.defaultSeededRouteKeys) {
        this.routes.delete(key);
      }
      this.defaultSeededRouteKeys.clear();
    }
  }

  private getActiveCatalogSnapshot(): NavigationCatalogSnapshot | null {
    const fromProvider = this.catalogProvider?.() ?? null;
    if (fromProvider) return fromProvider;
    return this.catalogSnapshot;
  }

  registerRoute(route: RouteCapabilityInfo): void {
    this.defaultSeededRouteKeys.delete(route.questKey);
    this.routes.set(route.questKey, structuredClone(route));
  }

  registerMappedRoutes(routes: readonly RouteCapabilityInfo[] = DEFAULT_MAPPED_NAVIGATION_ROUTES): number {
    const isDefaultSeed = routes === DEFAULT_MAPPED_NAVIGATION_ROUTES;
    for (const route of routes) {
      this.routes.set(route.questKey, structuredClone(route));
      if (isDefaultSeed) {
        this.defaultSeededRouteKeys.add(route.questKey);
      } else {
        this.defaultSeededRouteKeys.delete(route.questKey);
      }
    }
    return routes.length;
  }

  registerRoutesFromPlannerDataset(dataset: PlannerDataset, region: AiRegion): number {
    let added = 0;
    const reg = region.toUpperCase();
    for (const q of dataset.permanentQuests ?? []) {
      if (!q.routeSupported) continue;
      const questKey = `${reg}/${q.questId}/${q.phase}`;
      this.registerRoute({
        questKey,
        region: reg,
        questId: q.questId,
        phase: q.phase,
        name: q.name,
        autoNavSupported: true,
        apCost: q.apCost,
      });
      added += 1;
    }
    for (const ev of dataset.events ?? []) {
      if (ev.region.toUpperCase() !== reg) continue;
      for (const q of ev.farmingQuests ?? []) {
        if (!q.routeSupported) continue;
        const questKey = `${reg}/${q.questId}/${q.phase}`;
        this.registerRoute({
          questKey,
          region: reg,
          questId: q.questId,
          phase: q.phase,
          name: q.name,
          autoNavSupported: true,
          apCost: q.apCost,
        });
        added += 1;
      }
    }
    return added;
  }

  listRoutes(nowEpochMs?: number): RouteCapabilityInfo[] {
    const snap = this.getActiveCatalogSnapshot();
    if (snap) {
      const merged = new Map<string, RouteCapabilityInfo>();
      for (const [k, v] of this.routes.entries()) {
        if (!this.defaultSeededRouteKeys.has(k)) {
          merged.set(k, structuredClone(v));
        }
      }
      for (const entry of snap.entries) {
        merged.set(entry.questKey, toRouteCapabilityInfo(entry, nowEpochMs));
      }
      return [...merged.values()];
    }
    return [...this.routes.values()].map((r) => structuredClone(r));
  }

  getRoute(questKey: string, nowEpochMs?: number): RouteCapabilityInfo | null {
    const snap = this.getActiveCatalogSnapshot();
    if (snap) {
      const normalized = questKey.trim().toUpperCase();
      const entry = snap.entries.find((e) => e.questKey.toUpperCase() === normalized);
      if (entry) {
        return toRouteCapabilityInfo(entry, nowEpochMs);
      }
      if (!this.defaultSeededRouteKeys.has(questKey)) {
        const manual = this.routes.get(questKey);
        if (manual) return structuredClone(manual);
      }
      return null;
    }
    const r = this.routes.get(questKey);
    return r ? structuredClone(r) : null;
  }

  /**
   * Ingests a real finished `RuntimeRun` with `details.battle` statistics into `recordSettlement`,
   * deduplicated strictly by `run.runId` so repeated store updates never double-count drops or runs.
   */
  ingestRuntimeRunSettlement(
    run: RuntimeRun,
    scope: ProfileScope,
    options?: { authId?: string; questKey?: string; draftId?: string; apPerRun?: number },
  ): boolean {
    if (!['completed', 'stopped', 'attention', 'failed'].includes(run.status)) {
      return false;
    }
    const battle =
      run.details?.battle &&
      typeof run.details.battle === 'object' &&
      !Array.isArray(run.details.battle)
        ? (run.details.battle as Record<string, unknown>)
        : null;
    if (!battle) return false;
    const runs = typeof battle.runs === 'number' && Number.isFinite(battle.runs) ? battle.runs : 0;
    if (runs <= 0) return false;

    const questId = typeof run.details?.questId === 'number' ? run.details.questId : 0;
    const phase = typeof run.details?.phase === 'number' ? run.details.phase : 1;
    const derivedQuestKey =
      options?.questKey ??
      (questId > 0 ? `${scope.region}/${questId}/${phase}` : `${scope.region}/manual/${run.taskId ?? 'battle'}`);
    const knownRoute = this.getRoute(derivedQuestKey);
    const apPerRun = options?.apPerRun ?? knownRoute?.apCost ?? 40;

    const drops: Record<string, number> = {};
    if (battle.materials && typeof battle.materials === 'object' && !Array.isArray(battle.materials)) {
      for (const [itemId, qty] of Object.entries(battle.materials as Record<string, unknown>)) {
        if (typeof qty === 'number' && Number.isFinite(qty) && qty > 0) {
          drops[itemId] = qty;
        }
      }
    }

    const totalTimeMs =
      typeof battle.totalTimeMs === 'number' && Number.isFinite(battle.totalTimeMs)
        ? battle.totalTimeMs
        : 0;
    const refills =
      typeof battle.refills === 'number' && Number.isFinite(battle.refills) ? battle.refills : 0;
    const supportMisses =
      typeof battle.supportMisses === 'number' && Number.isFinite(battle.supportMisses)
        ? battle.supportMisses
        : 0;

    const stopReason: BattleRunLogRecord['stopReason'] =
      run.status === 'completed'
        ? 'completed'
        : run.status === 'stopped'
          ? 'user_stopped'
          : run.status === 'failed'
            ? 'error'
            : 'disconnected';

    return this.recordSettlement({
      battleInstanceId: run.runId,
      authId: options?.authId,
      profileId: scope.profileId,
      region: scope.region,
      questKey: derivedQuestKey,
      draftId: options?.draftId ?? run.taskId ?? 'runtime_battle',
      settledAt: run.messages[run.messages.length - 1]?.time ?? new Date().toISOString(),
      durationMs: totalTimeMs,
      apSpent: runs * apPerRun,
      applesUsed: refills,
      sqUsed: 0,
      drops,
      supportMisses,
      stopReason,
    });
  }

  approveBatch(params: {
    scope: ProfileScope;
    windowStart: string;
    windowEnd: string;
    allowedQuestKeys: string[];
    allowedDraftIds: string[];
    maxRuns: number;
    maxAp: number;
    maxApples: number;
    allowSq?: boolean;
    targetItemId?: string;
    targetItemCount?: number;
    allowAutoSwitchWithinApproved?: boolean;
  }): DailyBatchAuthorization {
    // Only verified navigable routes may be approved for automated switching
    for (const qk of params.allowedQuestKeys) {
      const route = this.getRoute(qk);
      if (!route || !route.autoNavSupported || route.expired) {
        throw new Error(`ROUTE_NOT_APPROVED_FOR_AUTOMATION: ${qk}`);
      }
    }
    const auth: DailyBatchAuthorization = {
      authId: `daily_auth_${++this.seq}`,
      profileId: params.scope.profileId,
      region: params.scope.region,
      windowStart: params.windowStart,
      windowEnd: params.windowEnd,
      allowedQuestKeys: [...params.allowedQuestKeys],
      allowedDraftIds: [...params.allowedDraftIds],
      maxRuns: Math.max(1, params.maxRuns),
      maxAp: Math.max(0, params.maxAp),
      maxApples: Math.max(0, params.maxApples),
      allowSq: Boolean(params.allowSq),
      targetItemId: params.targetItemId,
      targetItemCount: params.targetItemCount,
      allowAutoSwitchWithinApproved: Boolean(params.allowAutoSwitchWithinApproved),
      includesAiRecoveryPermission: false,
    };
    this.authorizations.set(auth.authId, auth);
    this.budgetUsedByAuth.set(auth.authId, {
      runs: 0,
      apSpent: 0,
      applesUsed: 0,
      sqUsed: 0,
      drops: {},
      retries: 0,
    });
    return structuredClone(auth);
  }

  /** Record a disconnect retry: strictly increments retry count without resetting any consumed budget. */
  recordDisconnectRetry(authId: string): void {
    const used = this.budgetUsedByAuth.get(authId);
    if (used) {
      used.retries += 1;
    }
  }

  /**
   * Idempotent battle settlement ingestion keyed by battleInstanceId.
   * Returns false if this battle instance was already reconciled.
   */
  recordSettlement(log: BattleRunLogRecord): boolean {
    if (this.settledBattleIds.has(log.battleInstanceId)) {
      return false;
    }
    this.settledBattleIds.add(log.battleInstanceId);
    this.runLogs.push(structuredClone(log));
    if (log.authId) {
      const used = this.budgetUsedByAuth.get(log.authId);
      if (used) {
        used.runs += 1;
        used.apSpent += log.apSpent;
        used.applesUsed += log.applesUsed;
        used.sqUsed += log.sqUsed;
        for (const [itemId, qty] of Object.entries(log.drops)) {
          used.drops[itemId] = (used.drops[itemId] ?? 0) + qty;
        }
      }
    }
    return true;
  }

  /**
   * Host gate before every next quest/team run in an approved daily batch.
   */
  canDispatchNextRun(params: {
    authId: string;
    scope: ProfileScope;
    questKey: string;
    draftId: string;
    nowIso: string;
    nextRunNeedsApple?: boolean;
    nextRunNeedsSq?: boolean;
  }): DailyDispatchDecision {
    const auth = this.authorizations.get(params.authId);
    const used = this.budgetUsedByAuth.get(params.authId);
    if (!auth || !used) {
      return {
        allowed: false,
        action: 'pause_needs_new_auth',
        reason: tai('ai.tools.daily.noAuth', '未找到有效的日常托管授权'),
        remainingRuns: 0,
        remainingAp: 0,
        remainingApples: 0,
      };
    }
    if (auth.profileId !== params.scope.profileId || auth.region !== params.scope.region) {
      return {
        allowed: false,
        action: 'pause_needs_new_auth',
        reason: tai('ai.tools.daily.scopeMismatch', '账号或区服与批次授权不匹配'),
        remainingRuns: 0,
        remainingAp: 0,
        remainingApples: 0,
      };
    }

    const remRuns = Math.max(0, auth.maxRuns - used.runs);
    const remAp = Math.max(0, auth.maxAp - used.apSpent);
    const remApples = Math.max(0, auth.maxApples - used.applesUsed);

    // 1. Time window check
    const nowMs = Date.parse(params.nowIso);
    if (nowMs < Date.parse(auth.windowStart) || nowMs > Date.parse(auth.windowEnd)) {
      return {
        allowed: false,
        action: 'pause_needs_new_auth',
        reason: tai('ai.tools.daily.outsideWindow', '当前时间不在已批准的托管时间窗内'),
        remainingRuns: remRuns,
        remainingAp: remAp,
        remainingApples: remApples,
      };
    }

    // 2. Stop immediately if material target already reached
    if (auth.targetItemId && auth.targetItemCount !== undefined) {
      const gained = used.drops[auth.targetItemId] ?? 0;
      if (gained >= auth.targetItemCount) {
        return {
          allowed: false,
          action: 'stop_target_reached',
          reason: tai(
            'ai.tools.daily.targetReached',
            '目标素材 {{itemId}} 已达成（{{gained}}/{{target}}），立即停止',
            { itemId: auth.targetItemId, gained, target: auth.targetItemCount },
          ),
          remainingRuns: remRuns,
          remainingAp: remAp,
          remainingApples: remApples,
        };
      }
    }

    // 3. Stop immediately if run/AP/apple/SQ budgets exhausted
    if (remRuns <= 0) {
      return {
        allowed: false,
        action: 'stop_target_reached',
        reason: tai('ai.tools.daily.maxRunsReached', '已达批准场次上限（{{used}}/{{max}}）', {
          used: used.runs,
          max: auth.maxRuns,
        }),
        remainingRuns: 0,
        remainingAp: remAp,
        remainingApples: remApples,
      };
    }
    if (params.nextRunNeedsSq && !auth.allowSq) {
      return {
        allowed: false,
        action: 'stop_budget_exhausted',
        reason: tai('ai.tools.daily.sqForbidden', '默认禁止消耗圣晶石，请先重新授权或停止'),
        remainingRuns: remRuns,
        remainingAp: remAp,
        remainingApples: remApples,
      };
    }
    if (params.nextRunNeedsApple && remApples <= 0) {
      return {
        allowed: false,
        action: 'stop_budget_exhausted',
        reason: tai(
          'ai.tools.daily.applesExhausted',
          '苹果预算已耗尽（{{used}}/{{max}}），不会自动追加',
          { used: used.applesUsed, max: auth.maxApples },
        ),
        remainingRuns: remRuns,
        remainingAp: remAp,
        remainingApples: 0,
      };
    }

    // 4. Quest & team scope check
    if (!auth.allowedQuestKeys.includes(params.questKey)) {
      return {
        allowed: false,
        action: 'pause_needs_new_auth',
        reason: tai(
          'ai.tools.daily.questNotAllowed',
          '关卡 {{questKey}} 不在已批准范围内，换本需要新授权',
          { questKey: params.questKey },
        ),
        remainingRuns: remRuns,
        remainingAp: remAp,
        remainingApples: remApples,
      };
    }
    if (!auth.allowedDraftIds.includes(params.draftId)) {
      return {
        allowed: false,
        action: 'pause_needs_new_auth',
        reason: tai(
          'ai.tools.daily.draftNotAllowed',
          '编队 {{draftId}} 不在已批准范围内，换队需要新授权',
          { draftId: params.draftId },
        ),
        remainingRuns: remRuns,
        remainingAp: remAp,
        remainingApples: remApples,
      };
    }

    // 5. Route live validity & AP check
    const route = this.getRoute(params.questKey, Date.parse(params.nowIso) || Date.now());
    if (!route || !route.autoNavSupported || route.expired) {
      return {
        allowed: false,
        action: 'pause_route_unavailable',
        reason: tai(
          'ai.tools.daily.routeUnavailable',
          '关卡 {{questKey}} 已过期或导航路线不可用，暂停等待处理',
          { questKey: params.questKey },
        ),
        remainingRuns: remRuns,
        remainingAp: remAp,
        remainingApples: remApples,
      };
    }
    if (remAp < route.apCost) {
      return {
        allowed: false,
        action: 'stop_budget_exhausted',
        reason: tai(
          'ai.tools.daily.apInsufficient',
          '剩余 AP 预算不足（剩余 {{remAp}} < 本场 {{apCost}}）',
          { remAp, apCost: route.apCost },
        ),
        remainingRuns: remRuns,
        remainingAp: remAp,
        remainingApples: remApples,
      };
    }

    return {
      allowed: true,
      action: 'dispatch',
      reason: tai('ai.tools.daily.dispatchAllowed', '在已批准范围内，允许派发下一场'),
      remainingRuns: remRuns,
      remainingAp: remAp,
      remainingApples: remApples,
    };
  }

  /**
   * Reconcile logged battles after snapshotTimestamp to prevent double-counting drops
   * and compute actual average duration + drop rate for plan calibration.
   * Enriches with Phase 4 P4-3 6-phase telemetry breakdown grouped by `deviceClass` when available.
   */
  reviewRuns(params: {
    scope: ProfileScope;
    questKey?: string;
    snapshotScannedAt?: string;
    remainingDeficit?: number;
    targetItemId?: string;
    dailyApBudget?: number;
    deviceClass?: TelemetryDeviceClass;
    planId?: string;
    planFingerprint?: string;
  }): RunsReviewResult {
    const matching = this.runLogs.filter(
      (l) =>
        l.profileId === params.scope.profileId &&
        l.region === params.scope.region &&
        (!params.questKey || l.questKey === params.questKey),
    );
    const snapMs = params.snapshotScannedAt ? Date.parse(params.snapshotScannedAt) : 0;
    const totalDrops: Record<string, number> = {};
    const deltaDrops: Record<string, number> = {};
    let totalDuration = 0;
    let supportMisses = 0;
    let afterSnapCount = 0;

    for (const log of matching) {
      totalDuration += log.durationMs;
      supportMisses += log.supportMisses;
      const isAfterSnap = Date.parse(log.settledAt) > snapMs;
      if (isAfterSnap) afterSnapCount += 1;
      for (const [itemId, qty] of Object.entries(log.drops)) {
        totalDrops[itemId] = (totalDrops[itemId] ?? 0) + qty;
        if (isAfterSnap) {
          deltaDrops[itemId] = (deltaDrops[itemId] ?? 0) + qty;
        }
      }
    }

    // Query Phase 4 P4-3 structured run breakdown telemetry (strictly scoped by profile + server)
    const server = toTelemetryServer(params.scope.region);
    const extractedQuestId = extractQuestIdFromKey(params.questKey);
    const rawTelemetry = this.telemetryRunsProvider
      ? this.telemetryRunsProvider({
          profileId: params.scope.profileId,
          server,
          deviceClass: params.deviceClass,
          planId: params.planId,
          planFingerprint: params.planFingerprint,
        }).filter((rec) => {
          if (!params.questKey) return true;
          return rec.questId === params.questKey || rec.questId === extractedQuestId;
        })
      : [];

    const summaries = summarizeRunTelemetry(rawTelemetry, {
      deviceClass: params.deviceClass,
    });

    let telemetryBreakdown: TelemetryRunsReviewBreakdown | null = null;
    if (summaries.length > 0) {
      const byDeviceClass: DeviceTelemetryReviewBreakdown[] = summaries.map((s) => ({
        deviceClass: s.deviceClass,
        sampleCount: s.sampleCount,
        cleanSampleCount: s.cleanSampleCount,
        completedCount: s.completedCount,
        contaminatedCount: s.contaminatedCount,
        meanPhasesMs: { ...s.meanPhasesMs },
        medianPhasesMs: { ...s.medianPhasesMs },
        meanDurationMs: s.meanDurationMs,
        medianDurationMs: s.medianDurationMs,
        topBottleneckPhase: computeTopBottleneckPhase(s.meanPhasesMs, s.medianPhasesMs),
        avgSupportRefreshes: round4(s.avgSupportRefreshes),
        avgSupportScrolls: round4(s.avgSupportScrolls),
        avgFollowupExtraMs: s.avgFollowupExtraMs,
        actual3TRate: round4(s.actual3TRate),
        unattendedRate: round4(s.unattendedRate),
      }));

      const totalTelemetryRuns = byDeviceClass.reduce((acc, d) => acc + d.sampleCount, 0);
      const cleanRuns = byDeviceClass.reduce((acc, d) => acc + d.cleanSampleCount, 0);
      const contaminatedCount = byDeviceClass.reduce((acc, d) => acc + d.contaminatedCount, 0);
      const totalCompleted = byDeviceClass.reduce((acc, d) => acc + d.completedCount, 0);
      const weightedRefreshes =
        cleanRuns > 0
          ? byDeviceClass.reduce((acc, d) => acc + d.avgSupportRefreshes * d.cleanSampleCount, 0) /
            cleanRuns
          : 0;
      const weighted3T =
        totalCompleted > 0
          ? byDeviceClass.reduce((acc, d) => acc + d.actual3TRate * d.completedCount, 0) /
            totalCompleted
          : 0;
      const weightedUnattended =
        totalTelemetryRuns > 0
          ? byDeviceClass.reduce((acc, d) => acc + d.unattendedRate * d.sampleCount, 0) /
            totalTelemetryRuns
          : 0;

      const primary = byDeviceClass[0] ?? null;
      telemetryBreakdown = {
        totalRuns: totalTelemetryRuns,
        cleanRuns,
        contaminatedCount,
        byDeviceClass,
        primaryDeviceClass: primary?.deviceClass ?? null,
        topBottleneckPhase: primary?.topBottleneckPhase ?? null,
        avgSupportRefreshes: round4(weightedRefreshes),
        actual3TRate: round4(weighted3T),
        unattendedRate: round4(weightedUnattended),
      };
    }

    // If legacy run logs are absent but P4-3 telemetry records exist, reconcile summary fields from telemetry
    let totalRuns = matching.length;
    let avgDurationMs = totalRuns > 0 ? Math.round(totalDuration / totalRuns) : 0;
    if (matching.length === 0 && rawTelemetry.length > 0) {
      totalRuns = rawTelemetry.length;
      for (const rec of rawTelemetry) {
        const isAfterSnap = rec.startedAt > snapMs;
        if (isAfterSnap) afterSnapCount += 1;
        if (rec.dropsObserved) {
          for (const [itemId, qty] of Object.entries(rec.dropsObserved)) {
            if (typeof qty === 'number' && Number.isFinite(qty) && qty > 0) {
              totalDrops[itemId] = (totalDrops[itemId] ?? 0) + qty;
              if (isAfterSnap) {
                deltaDrops[itemId] = (deltaDrops[itemId] ?? 0) + qty;
              }
            }
          }
        }
      }
      // Use primary deviceClass clean mean duration (excludes contaminated runs and never mixes devices)
      avgDurationMs = telemetryBreakdown?.byDeviceClass[0]?.meanDurationMs ?? 0;
    }

    const observedRate =
      totalRuns > 0 && params.targetItemId
        ? (totalDrops[params.targetItemId] ?? 0) / totalRuns
        : null;
    const estRemainingRuns =
      observedRate && observedRate > 0 && params.remainingDeficit !== undefined
        ? Math.ceil(Math.max(0, params.remainingDeficit) / observedRate)
        : null;
    const apCost = params.questKey ? (this.getRoute(params.questKey)?.apCost ?? 40) : 40;
    const dailyAp = Math.max(1, params.dailyApBudget ?? 288);
    const estDays =
      estRemainingRuns !== null ? Math.ceil((estRemainingRuns * apCost) / dailyAp) : null;

    return {
      totalRuns,
      reconciledAfterSnapshotRuns: afterSnapCount,
      avgDurationMs,
      totalDrops,
      reconciledDeltaDrops: deltaDrops,
      observedDropRatePerRun: observedRate,
      supportMisses,
      estimatedRemainingRuns: estRemainingRuns,
      estimatedDaysToFinish: estDays,
      dataSource: telemetryBreakdown ? 'telemetry' : 'legacy_only',
      telemetryBreakdown,
    };
  }
}

export function registerDailyAutomationTools(
  registry: HostToolRegistry,
  manager: DailyAutomationManager,
): void {
  registry.register({
    name: 'route.capabilities',
    label: tai('ai.tools.daily.routeCapLabel', '检查关卡自动导航覆盖能力'),
    description: 'Check whether target quests have verified auto-navigation routes and are currently open.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { questKeys: { type: 'array', items: { type: 'string' } } },
      required: ['questKeys'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const keys = (params.questKeys as string[]) ?? [];
      const results = keys.map((k) => {
        const info = manager.getRoute(k);
        return (
          info ?? {
            questKey: k,
            autoNavSupported: false,
            expired: false,
            note: tai('ai.tools.daily.routeManualNote', '需手动进入（尚未配置自动导航路线）'),
          }
        );
      });
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.daily.routeCapSummary',
          '已核对 {{total}} 条导航路线（可自动定位 {{supported}} 条）',
          {
            total: results.length,
            supported: results.filter((r) => r.autoNavSupported && !r.expired).length,
          },
        ),
        data: { routes: results },
      };
    },
  });

  registry.register({
    name: 'task.preview',
    label: tai('ai.tools.daily.taskPreviewLabel', '预览刷本任务队列差异'),
    description:
      'Generate a TaskDraft preview listing execution constraints, conversion loss, and AP/apple budget without starting any task.',
    effect: 'draft_write',
    allowedScopes: ['chat', 'mcp'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        questKey: { type: 'string' },
        draftId: { type: 'string' },
        runs: { type: 'number' },
        maxApples: { type: 'number' },
        conversionNotes: { type: 'array', items: { type: 'string' } },
      },
      required: ['questKey', 'draftId', 'runs'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const route = manager.getRoute(String(params.questKey));
      const runs = Math.max(1, Number(params.runs));
      const apBudget = runs * (route?.apCost ?? 40);
      const taskDraft = {
        questKey: String(params.questKey),
        draftId: String(params.draftId),
        runs,
        apBudget,
        maxApples: Number(params.maxApples ?? 0),
        allowSq: false,
        autoNavSupported: Boolean(route?.autoNavSupported && !route?.expired),
        conversionNotes: (params.conversionNotes as string[] | undefined) ?? [],
        started: false,
        includesAiRecoveryPermission: false,
      };
      const ref = ctx.artifacts.put({
        type: 'TaskDraft',
        scope: ctx.scope,
        summary: tai(
          'ai.tools.daily.taskPreviewArtifact',
          '任务预览：{{questKey}} ×{{runs}}（预计 {{apBudget}} AP，未启动）',
          { questKey: taskDraft.questKey, runs, apBudget },
        ),
        source: 'task.preview',
        data: taskDraft,
      });
      return {
        status: taskDraft.autoNavSupported ? 'ok' : 'incomplete',
        summary: tai(
          'ai.tools.daily.taskPreviewSummary',
          '已生成任务预览 {{refId}}（不会自动启动；默认禁圣晶石；不含 AI 修复权限）',
          { refId: ref.refId },
        ),
        data: taskDraft,
        artifactRef: ref.refId,
      };
    },
  });

  registry.register({
    name: 'runs.review',
    label: tai('ai.tools.daily.runsReviewLabel', '汇总周回统计与掉落对账'),
    description:
      'Reconcile settled runs with snapshot timestamps, 6-phase telemetry durations grouped by deviceClass (excluding paused/manual-takeover contamination from clean means), bottleneck phase, and calibrated remaining runs/days.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questKey: { type: 'string' },
        snapshotScannedAt: { type: 'string' },
        remainingDeficit: { type: 'number' },
        targetItemId: { type: 'string' },
        dailyApBudget: { type: 'number' },
        deviceClass: {
          type: 'string',
          enum: ['windows_emu', 'android_local', 'android_vdisplay'],
          description: 'Optional device class filter to isolate emulator vs Android physical timings',
        },
        planId: { type: 'string', description: 'Optional battle plan ID filter' },
        planFingerprint: { type: 'string', description: 'Optional battle plan version fingerprint filter' },
      },
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const deviceClassRaw = params.deviceClass ? String(params.deviceClass) : undefined;
      const deviceClass: TelemetryDeviceClass | undefined =
        deviceClassRaw === 'windows_emu' ||
        deviceClassRaw === 'android_local' ||
        deviceClassRaw === 'android_vdisplay'
          ? deviceClassRaw
          : undefined;
      const review = manager.reviewRuns({
        scope: ctx.scope,
        questKey: params.questKey ? String(params.questKey) : undefined,
        snapshotScannedAt: params.snapshotScannedAt ? String(params.snapshotScannedAt) : undefined,
        remainingDeficit: params.remainingDeficit !== undefined ? Number(params.remainingDeficit) : undefined,
        targetItemId: params.targetItemId ? String(params.targetItemId) : undefined,
        dailyApBudget: params.dailyApBudget !== undefined ? Number(params.dailyApBudget) : undefined,
        deviceClass,
        planId: params.planId ? String(params.planId) : undefined,
        planFingerprint: params.planFingerprint ? String(params.planFingerprint) : undefined,
      });
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.daily.runsReviewSummary',
          '共统计 {{total}} 场周回（快照后新增 {{afterSnap}} 场，均耗时 {{avgSec}}s）',
          {
            total: review.totalRuns,
            afterSnap: review.reconciledAfterSnapshotRuns,
            avgSec: Math.round(review.avgDurationMs / 1000),
          },
        ),
        data: review,
      };
    },
  });
}
