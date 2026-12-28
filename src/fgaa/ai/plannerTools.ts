import type { SchedulePolicy } from '@/types/interface';
import type { ExtendedSupportCriteria } from '../partyEditorConfig';
import { estimateSupportScarcity } from '../telemetry/liquidityEstimator';
import { evaluateParetoPlans } from '../telemetry/paretoCalculator';
import {
  summarizeRunTelemetry,
  type TelemetryStore,
} from '../telemetry/telemetryStore';
import type {
  ParetoBaselineEstimationInput,
  ParetoPlanEvaluation,
  ParetoPlanInput,
  RunBreakdownRecord,
  RunTelemetryFilter,
  SupportLiquidityProfile,
  SupportScarcityEstimate,
  TelemetryDeviceClass,
  TelemetryServer,
  TelemetrySupportClassTab,
} from '../telemetry/types';
import type { AccountSnapshotStore } from './accountSnapshot';
import {
  aiRegionToChaldeaRegion,
  computeServantGrowthCost,
  queryChaldeaDualRegion,
  type ChaldeaDataProvider,
  type ServantGrowthTable,
} from './chaldeaDataAdapter';
import {
  allocateInventory,
  compareFarmingRoutes,
  type EventScheduleItem,
  type LongTermPlanStore,
  type PlanStep,
} from './longTermPlanner';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';
import type { AiRegion } from './types';
import type { QuestRefData } from './verifyBattleTools';
import { tai } from './aiLocaleText';

export interface ScheduleInstanceSummary {
  instanceId: string;
  instanceName: string;
  policies: SchedulePolicy[];
}

export interface SchedulePolicyAdapter {
  listInstances(): ScheduleInstanceSummary[];
  upsertPolicy(
    instanceId: string,
    policy: Omit<SchedulePolicy, 'id'> & { id?: string },
  ): SchedulePolicy;
  togglePolicy(instanceId: string, policyId: string, enabled: boolean): SchedulePolicy | null;
  deletePolicy(instanceId: string, policyId: string): boolean;
}

export function createInMemoryScheduleAdapter(): SchedulePolicyAdapter {
  const store = new Map<string, { name: string; policies: SchedulePolicy[] }>([
    ['default', { name: tai('ai.tools.plan.defaultInstance', '默认实例'), policies: [] }],
  ]);
  return {
    listInstances: () =>
      [...store.entries()].map(([instanceId, item]) => ({
        instanceId,
        instanceName: item.name,
        policies: item.policies.map((p) => ({ ...p, weekdays: [...p.weekdays], times: [...p.times] })),
      })),
    upsertPolicy: (instanceId, policy) => {
      const targetId = instanceId || 'default';
      const entry = store.get(targetId) ?? { name: targetId, policies: [] };
      const id = policy.id || `sched_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const next: SchedulePolicy = {
        id,
        name: policy.name,
        enabled: policy.enabled,
        weekdays: [...new Set(policy.weekdays)].sort((a, b) => a - b),
        times: [...new Set(policy.times)].sort((a, b) => a.localeCompare(b)),
        ...(policy.actionType ? { actionType: policy.actionType } : {}),
        ...(policy.notificationTitle ? { notificationTitle: policy.notificationTitle } : {}),
        ...(policy.notificationBody ? { notificationBody: policy.notificationBody } : {}),
        ...(policy.oneShotDate ? { oneShotDate: policy.oneShotDate } : {}),
      };
      const idx = entry.policies.findIndex((p) => p.id === id);
      if (idx >= 0) entry.policies[idx] = next;
      else entry.policies.push(next);
      store.set(targetId, entry);
      return next;
    },
    togglePolicy: (instanceId, policyId, enabled) => {
      const entry = store.get(instanceId);
      if (!entry) return null;
      const target = entry.policies.find((p) => p.id === policyId);
      if (!target) return null;
      target.enabled = enabled;
      return { ...target };
    },
    deletePolicy: (instanceId, policyId) => {
      const entry = store.get(instanceId);
      if (!entry) return false;
      const before = entry.policies.length;
      entry.policies = entry.policies.filter((p) => p.id !== policyId);
      return entry.policies.length < before;
    },
  };
}

const MINUTE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export interface PlannerDataset {
  events: EventScheduleItem[];
  permanentQuests: EventScheduleItem['farmingQuests'];
  servantGrowthTables?: Record<number, ServantGrowthTable>;
  dataVersion: string;
  nowIso?: () => string;
}

export type PlannerDatasetProvider = (region: AiRegion) => Promise<PlannerDataset | null>;

export interface FarmCompareCandidatePlanInput {
  planId: string;
  name: string;
  questId?: string;
  apCost?: number;
  bonusCeCount?: number;
  baseDropsPerRun?: number;
  dropBonusMultiplier?: number;
  boxesPerRun?: number;
  bondPerRun?: number;
  deviceClass?: TelemetryDeviceClass;
  supportCriteria?: ExtendedSupportCriteria;
  resolvedClassTab?: TelemetrySupportClassTab;
  estimation?: ParetoBaselineEstimationInput;
  estimatedUnattendedRate?: number;
}

export interface FarmCompareParetoPlanSummary extends ParetoPlanEvaluation {
  /** Alias for amortizedRefreshSec matching Phase 4 P4-3 AI tool contract. */
  amortizedSupportRefreshSec: number;
  supportScarcity: SupportScarcityEstimate | null;
}

export interface FarmCompareSprintComparison {
  hours: number;
  fasterPlanId: string;
  fasterPlanName: string;
  higherBonusPlanId: string;
  higherBonusPlanName: string;
  sameWinner: boolean;
  durationSavedSecPerRun: number;
  expectedRunsDelta: number;
  expectedBoxesDelta: number;
  expectedDropsDelta: number;
  expectedBondDelta: number;
  summary: string;
}

export interface FarmCompareParetoAnalysis {
  sprintHours: number;
  deviceClass: TelemetryDeviceClass;
  paretoFrontierIds: string[];
  dominatedIds: string[];
  bestByDropPerApId: string | null;
  bestByThroughputId: string | null;
  bestByUnattendedId: string | null;
  plans: FarmCompareParetoPlanSummary[];
  sprintComparison: FarmCompareSprintComparison | null;
}

function normalizeTelemetryServer(region: AiRegion): TelemetryServer {
  const upper = region.toUpperCase();
  if (upper === 'CN' || upper === 'JP' || upper === 'NA' || upper === 'TW' || upper === 'KR') {
    return upper;
  }
  return 'CN';
}

function roundNum(value: number, decimals = 2): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function buildSprintComparison(
  plans: FarmCompareParetoPlanSummary[],
  bestByThroughputId: string | null,
  bestByDropPerApId: string | null,
  sprintHours: number,
): FarmCompareSprintComparison | null {
  if (plans.length < 2) return null;
  const byId = new Map(plans.map((p) => [p.planId, p]));
  const faster =
    (bestByThroughputId ? byId.get(bestByThroughputId) : undefined) ??
    [...plans].sort((a, b) => b.boxesPerHour - a.boxesPerHour || b.runsPerHour - a.runsPerHour)[0];
  let higherBonus =
    (bestByDropPerApId ? byId.get(bestByDropPerApId) : undefined) ??
    [...plans].sort((a, b) => b.dropPerAp - a.dropPerAp)[0];
  if (higherBonus.planId === faster.planId) {
    const runnerUp = [...plans]
      .filter((p) => p.planId !== faster.planId)
      .sort((a, b) => b.dropPerAp - a.dropPerAp || b.boxesPerHour - a.boxesPerHour)[0];
    if (runnerUp) {
      higherBonus = runnerUp;
    }
  }

  const sameWinner = faster.planId === higherBonus.planId;
  const durationSavedSecPerRun = roundNum(
    higherBonus.effectiveDurationSec - faster.effectiveDurationSec,
    2,
  );
  const expectedRunsDelta = roundNum(
    faster.sprintProjection.expectedRuns - higherBonus.sprintProjection.expectedRuns,
    2,
  );
  const expectedBoxesDelta = roundNum(
    faster.sprintProjection.expectedBoxes - higherBonus.sprintProjection.expectedBoxes,
    2,
  );
  const expectedDropsDelta = roundNum(
    faster.sprintProjection.expectedDrops - higherBonus.sprintProjection.expectedDrops,
    2,
  );
  const expectedBondDelta = roundNum(
    faster.sprintProjection.expectedBond - higherBonus.sprintProjection.expectedBond,
    1,
  );

  const summary =
    durationSavedSecPerRun > 0 && expectedBoxesDelta > 0
      ? `${faster.name} 单局快 ${durationSavedSecPerRun}s，${sprintHours} 小时预计多刷 ${expectedBoxesDelta} 池（+${expectedRunsDelta} 局）`
      : `${faster.name} 与 ${higherBonus.name} 在 ${sprintHours} 小时窗口内预计差值 ${expectedBoxesDelta} 池（耗时差 ${durationSavedSecPerRun}s/局）`;

  return {
    hours: sprintHours,
    fasterPlanId: faster.planId,
    fasterPlanName: faster.name,
    higherBonusPlanId: higherBonus.planId,
    higherBonusPlanName: higherBonus.name,
    sameWinner,
    durationSavedSecPerRun,
    expectedRunsDelta,
    expectedBoxesDelta,
    expectedDropsDelta,
    expectedBondDelta,
    summary,
  };
}

/**
 * Registers AI-4 tools:
 * - sources.search, calendar.search, quest.inspect
 * - growth.cost, inventory.allocate, plans.conflicts, events.exchange
 * - materials.sources, farm.optimize, farm.compare
 * - plans.list, plans.read, plans.draft, plans.recalculate, reminders.preview
 */
export function registerPlannerTools(
  registry: HostToolRegistry,
  deps: {
    snapshotStore: AccountSnapshotStore;
    planStore: LongTermPlanStore;
    dataset: PlannerDataset;
    plannerDatasetProvider?: PlannerDatasetProvider;
    scheduleAdapter?: SchedulePolicyAdapter;
    chaldeaProvider?: ChaldeaDataProvider;
    telemetryStore?: Pick<TelemetryStore, 'getRuns' | 'getLiquidityProfile'>;
    telemetryRunsProvider?: (filter?: RunTelemetryFilter) => RunBreakdownRecord[];
    liquidityProfileProvider?: () => SupportLiquidityProfile | null;
  },
): void {
  const resolveDataset = async (region: AiRegion): Promise<PlannerDataset> => {
    if (!deps.plannerDatasetProvider) return deps.dataset;
    try {
      const live = await deps.plannerDatasetProvider(region);
      if (!live) return deps.dataset;
      return {
        events: deps.dataset.events.length > 0 ? deps.dataset.events : live.events,
        permanentQuests:
          deps.dataset.permanentQuests.length > 0 ? deps.dataset.permanentQuests : live.permanentQuests,
        servantGrowthTables:
          deps.dataset.servantGrowthTables && Object.keys(deps.dataset.servantGrowthTables).length > 0
            ? { ...(live.servantGrowthTables ?? {}), ...deps.dataset.servantGrowthTables }
            : live.servantGrowthTables,
        dataVersion: live.dataVersion || deps.dataset.dataVersion,
        nowIso: deps.dataset.nowIso ?? live.nowIso,
      };
    } catch {
      return deps.dataset;
    }
  };
  const nowIso = () => deps.dataset.nowIso?.() ?? new Date().toISOString();
  const scheduleAdapter = deps.scheduleAdapter ?? createInMemoryScheduleAdapter();

  registry.register({
    name: 'calendar.search',
    label: tai('ai.tools.plan.calendarLabel', '检索区服活动档期'),
    description:
      'Search current and upcoming events (including JP-based Clairvoyance projections for CN/NA/TW/KR) with farming mechanic tags (lottery/raid/treasure_box/point/mission), lottery box materials, and JP reference dates. Excludes permanent/ongoing 2030-12-31 entries by default (set includePermanent=true to include them). Also returns `farmingHighlights` covering high-value lottery/raid/treasure_box events across the full horizon.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        region: {
          type: 'string',
          enum: ['CN', 'JP', 'NA', 'TW', 'KR'],
          description: 'Optional server region to query (defaults to player active region; pass "JP" to inspect JP live/historical schedule directly)',
        },
        itemId: { type: 'string', description: 'Optional material item ID to filter matching events' },
        tag: {
          type: 'string',
          enum: ['lottery', 'raid', 'treasure_box', 'digging', 'tower', 'point', 'mission', 'grand_duel', 'anniversary'],
          description: 'Optional farming mechanic tag filter',
        },
        onlyToday: { type: 'boolean', description: 'Only include events active today' },
        includePermanent: {
          type: 'boolean',
          description: 'Include permanent/ongoing entries (e.g. main story, advanced quests, permanent grand duels). Defaults to false so timed events are shown first.',
        },
        limit: { type: 'number', description: 'Max events returned (1..50, default 15)' },
        fromDate: { type: 'string', description: 'Optional inclusive lower bound date (YYYY-MM-DD or ISO)' },
        toDate: { type: 'string', description: 'Optional inclusive upper bound date (YYYY-MM-DD or ISO)' },
        includeDetails: {
          type: 'boolean',
          description: 'When true, include full shopItems and farmingQuests arrays (default false: compact summary)',
        },
      },
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const requestedRegion =
        typeof params.region === 'string' && ['CN', 'JP', 'NA', 'TW', 'KR'].includes(params.region.toUpperCase())
          ? (params.region.toUpperCase() as AiRegion)
          : ctx.scope.region;
      const dataset = await resolveDataset(requestedRegion);
      const nowMs = Date.parse(nowIso());
      const fromMs =
        typeof params.fromDate === 'string' && params.fromDate.trim()
          ? Date.parse(params.fromDate.trim())
          : Number.NaN;
      const toMs =
        typeof params.toDate === 'string' && params.toDate.trim()
          ? Date.parse(
              params.toDate.trim().length === 10
                ? `${params.toDate.trim()}T23:59:59.999Z`
                : params.toDate.trim(),
            )
          : Number.NaN;
      const limit = Math.max(
        1,
        Math.min(50, Math.floor(typeof params.limit === 'number' && Number.isFinite(params.limit) ? params.limit : 15)),
      );
      const includeDetails = params.includeDetails === true;
      const includePermanent = params.includePermanent === true;
      const itemIdFilter = params.itemId ? String(params.itemId).trim() : '';
      const tagFilter = typeof params.tag === 'string' ? params.tag.trim().toLowerCase() : '';

      const isEventPermanent = (e: EventScheduleItem): boolean => {
        if (e.isPermanent === true) return true;
        if (e.eventTags?.includes('permanent')) return true;
        const sMs = e.startAt ? Date.parse(e.startAt) : Number.NaN;
        const eMs = e.endAt ? Date.parse(e.endAt) : Number.NaN;
        if (Number.isFinite(eMs) && eMs >= Date.parse('2029-12-01T00:00:00Z')) return true;
        if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs - sMs > 365 * 86_400_000) return true;
        return false;
      };
      const isActiveOrUpcomingPermanentRaid = (e: EventScheduleItem): boolean => {
        if (!isEventPermanent(e)) return false;
        const hasRaid = (e.eventTags ?? []).includes('raid') || (e.raidQuestCount ?? 0) > 0;
        if (!hasRaid) return false;
        const raidRefIso = e.raidStartAt ?? e.startAt;
        const raidRefMs = raidRefIso ? Date.parse(raidRefIso) : Number.NaN;
        // Include permanent-wrapper chapters (e.g. Final Chapter / Grand Proxy Raids) whose live raid
        // phase opens within the last 10 days or anytime in the future.
        return Number.isFinite(raidRefMs) && raidRefMs >= nowMs - 10 * 86_400_000;
      };
      const formatRegionalDateTime = (iso: string | null | undefined, region: AiRegion): string | null => {
        if (!iso) return null;
        const ms = Date.parse(iso);
        if (!Number.isFinite(ms)) return iso;
        const offsetHours = region === 'JP' || region === 'KR' ? 9 : region === 'NA' ? -7 : 8;
        const label = region === 'JP' || region === 'KR' ? 'UTC+9' : region === 'NA' ? 'UTC-7' : 'UTC+8';
        const d = new Date(ms + offsetHours * 3_600_000);
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} (${label})`;
      };

      let omittedPermanentCount = 0;
      const matched = dataset.events
        .filter((e) => {
          if (e.region !== requestedRegion) return false;
          const startMs = e.startAt ? Date.parse(e.startAt) : Number.NaN;
          const raidStartMs = e.raidStartAt ? Date.parse(e.raidStartAt) : Number.NaN;
          const endMs = e.endAt ? Date.parse(e.endAt) : Number.NaN;
          if (Number.isFinite(endMs) && endMs < nowMs) return false;
          if (params.onlyToday) {
            const raidToday =
              Number.isFinite(raidStartMs) &&
              raidStartMs <= nowMs + 24 * 3_600_000 &&
              raidStartMs >= nowMs - 10 * 86_400_000;
            if (!raidToday && Number.isFinite(startMs) && startMs > nowMs) return false;
          }
          if (Number.isFinite(fromMs)) {
            const refMs = Number.isFinite(raidStartMs)
              ? raidStartMs
              : Number.isFinite(endMs)
                ? endMs
                : startMs;
            if (Number.isFinite(refMs) && refMs < fromMs) return false;
          }
          if (Number.isFinite(toMs)) {
            const effStartMs = Number.isFinite(raidStartMs) ? raidStartMs : startMs;
            if (Number.isFinite(effStartMs) && effStartMs > toMs) return false;
          }
          if (tagFilter && !(e.eventTags ?? []).some((t) => t.toLowerCase() === tagFilter)) {
            return false;
          }
          if (itemIdFilter) {
            const hasItem =
              e.shopItems.some((s) => s.itemId === itemIdFilter) ||
              e.farmingQuests.some((q) => (q.dropsPerRun[itemIdFilter] ?? 0) > 0);
            if (!hasItem) return false;
          }
          if (!includePermanent && isEventPermanent(e) && !isActiveOrUpcomingPermanentRaid(e)) {
            omittedPermanentCount += 1;
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const aMs = Date.parse(a.raidStartAt ?? a.startAt ?? '') || 0;
          const bMs = Date.parse(b.raidStartAt ?? b.startAt ?? '') || 0;
          return aMs - bMs;
        });

      const compactDate = (iso: string | null | undefined): string | null =>
        typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : (iso ?? null);
      const HIGH_VALUE_TAGS = new Set(['lottery', 'raid', 'treasure_box', 'digging', 'grand_duel']);
      const farmingHighlights = matched
        .filter((e) => (e.eventTags ?? []).some((t) => HIGH_VALUE_TAGS.has(t)))
        .slice(0, 12)
        .map((e) => {
          const cleanName = e.name.replace(/\s+/g, ' ').trim();
          return {
            eventId: e.eventId,
            name: cleanName,
            startAt: compactDate(e.startAt),
            endAt: compactDate(e.endAt),
            ...(e.raidStartAt
              ? {
                  raidStartAt: e.raidStartAt,
                  raidStartLocal: formatRegionalDateTime(e.raidStartAt, requestedRegion),
                }
              : {}),
            ...(e.raidQuestCount && e.raidQuestCount > 0 ? { raidQuestCount: e.raidQuestCount } : {}),
            ...(e.raidBosses && e.raidBosses.length > 0 ? { raidBosses: e.raidBosses } : {}),
            ...(isActiveOrUpcomingPermanentRaid(e)
              ? {
                  raidPhaseNote:
                    '常驻章节内置全服限时柱子战/击退战（全服讨伐血量归零即结束，通常仅持续数小时至数日），请按 raidStartLocal 开刷！',
                }
              : {}),
            eventTags: e.eventTags ?? [],
            ...(e.lotteryMaterials && e.lotteryMaterials.length > 0
              ? { lotteryMaterials: e.lotteryMaterials }
              : {}),
            ...(e.openFarmingDifficulties && e.openFarmingDifficulties.length > 0
              ? { openFarmingDifficulties: e.openFarmingDifficulties }
              : {}),
          };
        });

      const sliced = matched.slice(0, limit);
      const anyInferred = sliced.some((e) => e.confidence === 'inferred_other_region');
      const projected = includeDetails
        ? sliced
        : sliced.map((e) => {
            const relevantShop = itemIdFilter
              ? e.shopItems.filter((s) => s.itemId === itemIdFilter)
              : [];
            const relevantQuests = itemIdFilter
              ? e.farmingQuests.filter((q) => (q.dropsPerRun[itemIdFilter] ?? 0) > 0)
              : [];
            const cleanName = e.name.replace(/\s+/g, ' ').trim();
            return {
              eventId: e.eventId,
              name: cleanName,
              startAt: compactDate(e.startAt),
              endAt: compactDate(e.endAt),
              ...(e.raidStartAt
                ? {
                    raidStartLocal: formatRegionalDateTime(e.raidStartAt, requestedRegion),
                  }
                : {}),
              ...(e.raidQuestCount && e.raidQuestCount > 0 ? { raidQuestCount: e.raidQuestCount } : {}),
              ...(e.exchangeEndAt && compactDate(e.exchangeEndAt) !== compactDate(e.endAt)
                ? { exchangeEndAt: compactDate(e.exchangeEndAt) }
                : {}),
              ...(e.jpStartAt && requestedRegion !== 'JP' ? { jpStartAt: compactDate(e.jpStartAt) } : {}),
              ...(e.isPermanent ? { isPermanent: true } : {}),
              ...(e.eventTags && e.eventTags.length > 0 ? { eventTags: e.eventTags } : {}),
              ...(e.lotteryMaterials && e.lotteryMaterials.length > 0
                ? { lotteryMaterials: e.lotteryMaterials }
                : {}),
              ...(e.openFarmingDifficulties && e.openFarmingDifficulties.length > 0
                ? { openFarmingDifficulties: e.openFarmingDifficulties }
                : {}),
              confidence: e.confidence,
              shopItemCount: e.shopItems.length,
              farmingQuestCount: e.farmingQuests.length,
              ...(relevantShop.length > 0
                ? {
                    matchedShop: relevantShop.map((s) => ({
                      itemId: s.itemId,
                      name: s.name,
                      quantity: s.quantity,
                    })),
                  }
                : {}),
              ...(relevantQuests.length > 0
                ? {
                    matchedQuests: relevantQuests.slice(0, 3).map((q) => ({
                      questId: q.questId,
                      name: q.name,
                      apCost: q.apCost,
                    })),
                  }
                : {}),
            };
          });

      return {
        status: 'ok',
        summary: tai('ai.tools.plan.calendarSummary', '检索到 {{count}} 项区服 {{region}} 档期记录', {
          count: matched.length,
          region: requestedRegion,
        }),
        data: {
          region: requestedRegion,
          dataVersion: dataset.dataVersion,
          ...(sliced[0]?.checkedAt ? { checkedAt: sliced[0].checkedAt } : {}),
          ...(anyInferred
            ? {
                clairvoyanceNote:
                  '标记为 inferred_other_region 的活动时间基于日服同期进度推算，具体开启与兑换时间以本服官方公告为准。',
              }
            : {}),
          totalMatched: matched.length,
          returnedCount: projected.length,
          truncated: matched.length > projected.length,
          ...(omittedPermanentCount > 0 ? { omittedPermanentCount } : {}),
          ...(farmingHighlights.length > 0 ? { farmingHighlights } : {}),
          events: projected,
        },
      };
    },
  });

  registry.register({
    name: 'sources.search',
    label: tai('ai.tools.plan.sourcesLabel', '检索公开活动与公告出处'),
    description: 'Return verified source references and confidence notes for events.',
    effect: 'network_public_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { eventId: { type: 'string' } },
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const dataset = await resolveDataset(ctx.scope.region);
      const hits = dataset.events
        .filter(
          (e) =>
            e.region === ctx.scope.region &&
            (!params.eventId || e.eventId === String(params.eventId)),
        )
        .map((e) => ({
          eventId: e.eventId,
          name: e.name,
          confidence: e.confidence,
          sourceRef: e.sourceRef,
          checkedAt: e.checkedAt,
          inferenceNote: e.inferenceNote,
        }));
      return {
        status: 'ok',
        summary: tai('ai.tools.plan.sourcesSummary', '已核对 {{count}} 条档期来源', {
          count: hits.length,
        }),
        data: { sources: hits },
        untrustedExternalData: true,
      };
    },
  });

  registry.register({
    name: 'quest.inspect',
    label: tai('ai.tools.plan.questInspectLabel', '查看关卡掉落与开放详情'),
    description:
      'Inspect quest AP cost, drop samples, repeatability, enemy waves, and auto-navigation status, and store a QuestRef artifact for downstream team/battle verification.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        questId: { type: 'number', description: 'Numeric FGO quest ID' },
        phase: { type: 'number', description: 'Optional quest phase (defaults to quest primary phase)' },
      },
      required: ['questId'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const dataset = await resolveDataset(ctx.scope.region);
      const qid = Number(params.questId);
      const allQuests = [
        ...dataset.permanentQuests,
        ...dataset.events.flatMap((e) => e.farmingQuests),
      ];
      const q = allQuests.find((x) => x.questId === qid);

      let questName = q?.name ?? '';
      let questPhase =
        typeof params.phase === 'number' && params.phase > 0 ? params.phase : (q?.phase ?? 1);
      let routeSupported = q?.routeSupported ?? false;
      let waves: QuestRefData['waves'] = [];

      if (!q && deps.chaldeaProvider) {
        const lookup = await queryChaldeaDualRegion(deps.chaldeaProvider, {
          kind: 'quest',
          activeRegion: ctx.scope.region,
          ids: [qid],
          limit: 5,
          signal: ctx.signal,
        });
        const first = lookup.alignedEntities.find((e) => e.id === qid) ?? lookup.alignedEntities[0];
        const primary =
          first?.regions[ctx.scope.region] ??
          first?.regions.JP ??
          (first ? Object.values(first.regions)[0] : undefined);
        if (first && primary) {
          questName = primary.name || `Quest ${qid}`;
          const phases = primary.entry.phasesWithEnemies?.length
            ? primary.entry.phasesWithEnemies
            : primary.entry.phases ?? [];
          if (!params.phase && phases.length > 0) {
            questPhase = phases[phases.length - 1];
          }
        }
      }

      if (!q && !questName) {
        return {
          status: 'failed',
          summary: tai('ai.tools.plan.questNotFound', '未找到关卡 {{questId}}', { questId: qid }),
        };
      }

      if (Array.isArray(q?.waves) && q.waves.length > 0) {
        waves = q.waves.map((w, idx) => ({
          wave: typeof w.wave === 'number' ? w.wave : idx + 1,
          enemies: Array.isArray(w.enemies)
            ? w.enemies.map((e) => ({
                name: String(e.name ?? 'Enemy'),
                hp: Number(e.hp ?? 0),
                className: String(e.className ?? 'Unknown'),
                ...(Array.isArray(e.traits) && e.traits.length > 0 ? { traits: e.traits } : {}),
              }))
            : [],
        }));
      }

      if (waves.length === 0 && deps.chaldeaProvider?.queryQuestPreview) {
        try {
          const preview = await deps.chaldeaProvider.queryQuestPreview({
            region: aiRegionToChaldeaRegion(ctx.scope.region),
            questId: qid,
            phase: questPhase,
          });
          if (Array.isArray(preview?.stages) && preview.stages.length > 0) {
            waves = preview.stages.map((w, idx) => ({
              wave: typeof w.wave === 'number' ? w.wave : idx + 1,
              enemies: Array.isArray(w.enemies)
                ? w.enemies.map((e) => ({
                    name: String(e.name ?? 'Enemy'),
                    hp: Number(e.hp ?? 0),
                    className: String(e.classId ?? 'Unknown'),
                  }))
                : [],
            }));
          }
        } catch {
          // Offline / unavailable preview falls back cleanly to basic QuestRef waves
        }
      }
      if (waves.length === 0) {
        waves = [{ wave: 1, enemies: [{ name: questName, hp: 0, className: 'Unknown' }] }];
      }

      const questRefData: QuestRefData = {
        region: ctx.scope.region,
        questId: qid,
        phase: questPhase,
        name: questName,
        waves,
        routeSupported,
      };
      const questArt = ctx.artifacts.put<QuestRefData>({
        type: 'QuestRef',
        scope: ctx.scope,
        summary: `${questName} (${qid} P${questPhase})`,
        source: 'quest.inspect',
        data: questRefData,
      });

      if (!q) {
        return {
          status: 'ok',
          summary: `${questName} (ID ${qid}, Phase ${questPhase}, QuestRef ${questArt.refId})`,
          data: {
            questId: qid,
            phase: questPhase,
            name: questName,
            routeSupported,
            waves,
            questRef: questArt.refId,
          },
          artifactRef: questArt.refId,
        };
      }
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.plan.questSummary',
          '{{name}} ({{apCost}} AP, 样本 {{samples}}, 自动导航={{autoNav}})',
          {
            name: q.name,
            apCost: q.apCost,
            samples: q.sampleCount,
            autoNav: q.routeSupported
              ? tai('ai.tools.plan.autoNavCovered', '已覆盖')
              : tai('ai.tools.plan.autoNavManual', '需手动'),
          },
        ),
        data: { ...q, waves, questRef: questArt.refId },
        artifactRef: questArt.refId,
      };
    },
  });

  registry.register({
    name: 'growth.cost',
    label: tai('ai.tools.plan.growthCostLabel', '展开从者养成消耗'),
    description:
      'Compute ascension, active skill, append skill, QP, lore, and material costs from servantId/stages using real growth tables, or merge explicit target items without adding unrequested Grail/Append steps.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        servantName: { type: 'string', description: 'Servant display name' },
        servantId: { type: 'number', description: 'Optional numeric Chaldea servant ID' },
        rarity: { type: 'number', description: 'Optional servant rarity (0..5)' },
        currentAscension: { type: 'number', description: 'Current ascension stage (0..4)' },
        targetAscension: { type: 'number', description: 'Target ascension stage (0..4)' },
        currentSkills: { type: 'array', description: 'Current [s1, s2, s3] levels (1..10)', items: { type: 'number' } },
        targetSkills: { type: 'array', description: 'Target [s1, s2, s3] levels (1..10)', items: { type: 'number' } },
        currentAppendSkills: { type: 'array', items: { type: 'number' } },
        targetAppendSkills: { type: 'array', items: { type: 'number' } },
        targets: {
          type: 'array',
          description: 'Optional explicit target materials to merge',
          items: {
            type: 'object',
            properties: {
              itemId: { type: 'string', description: 'Material item ID (e.g. "6505")' },
              name: { type: 'string', description: 'Material display name' },
              required: { type: 'number', description: 'Required quantity' },
            },
            required: ['itemId', 'name', 'required'],
            additionalProperties: false,
          },
        },
      },
      required: ['servantName'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const dataset = await resolveDataset(ctx.scope.region);
      const servantName = String(params.servantName ?? '').trim();
      const targets = Array.isArray(params.targets)
        ? (params.targets as Array<{ itemId: string; name: string; required: number }>)
        : [];
      const merged = new Map<string, { itemId: string; name: string; required: number }>();
      for (const t of targets) {
        if (!t?.itemId) continue;
        const prev = merged.get(t.itemId);
        merged.set(t.itemId, {
          itemId: t.itemId,
          name: t.name,
          required: (prev?.required ?? 0) + Number(t.required || 0),
        });
      }

      const hasStageSpec =
        params.servantId !== undefined ||
        params.targetAscension !== undefined ||
        Array.isArray(params.targetSkills) ||
        Array.isArray(params.targetAppendSkills);

      if (hasStageSpec) {
        let servantId = typeof params.servantId === 'number' ? params.servantId : 0;
        let rarity = typeof params.rarity === 'number' ? params.rarity : 4;
        let resolvedName = servantName;

        if (deps.chaldeaProvider && (!servantId || params.rarity === undefined)) {
          const lookup = await queryChaldeaDualRegion(deps.chaldeaProvider, {
            kind: 'servant',
            activeRegion: ctx.scope.region,
            ...(servantId > 0 ? { ids: [servantId] } : { search: servantName }),
            limit: 5,
            signal: ctx.signal,
          });
          const first = lookup.alignedEntities[0];
          const primary =
            first?.regions[ctx.scope.region] ?? first?.regions.JP ?? (first ? Object.values(first.regions)[0] : undefined);
          if (first && primary) {
            if (!servantId) servantId = first.id;
            if (params.rarity === undefined && typeof primary.rarity === 'number') rarity = primary.rarity;
            if (primary.name) resolvedName = primary.name;
          }
        }

        const table = servantId > 0 ? dataset.servantGrowthTables?.[servantId] : undefined;
        const computed = computeServantGrowthCost({
          servantId,
          name: resolvedName,
          rarity: table?.rarity ?? rarity,
          currentAscension: typeof params.currentAscension === 'number' ? params.currentAscension : undefined,
          targetAscension: typeof params.targetAscension === 'number' ? params.targetAscension : undefined,
          currentSkills: Array.isArray(params.currentSkills)
            ? ([
                Number(params.currentSkills[0] ?? 1),
                Number(params.currentSkills[1] ?? 1),
                Number(params.currentSkills[2] ?? 1),
              ] as [number, number, number])
            : undefined,
          targetSkills: Array.isArray(params.targetSkills)
            ? ([
                Number(params.targetSkills[0] ?? 1),
                Number(params.targetSkills[1] ?? 1),
                Number(params.targetSkills[2] ?? 1),
              ] as [number, number, number])
            : undefined,
          currentAppendSkills: Array.isArray(params.currentAppendSkills)
            ? params.currentAppendSkills.map(Number)
            : undefined,
          targetAppendSkills: Array.isArray(params.targetAppendSkills)
            ? params.targetAppendSkills.map(Number)
            : undefined,
          table,
        });
        for (const item of computed.items) {
          const prev = merged.get(item.itemId);
          merged.set(item.itemId, {
            itemId: item.itemId,
            name: item.name,
            required: (prev?.required ?? 0) + item.required,
          });
        }
        return {
          status: computed.missingMaterialTable && targets.length === 0 ? 'incomplete' : 'ok',
          summary: tai(
            'ai.tools.plan.growthCostSummary',
            '{{name}} 养成计算：总 QP {{qp}}，传承结晶 {{lores}}，共 {{count}} 项需求{{missingTableNote}}',
            {
              name: resolvedName,
              qp: computed.totalQp.toLocaleString(),
              lores: computed.crystallizedLoreCount,
              count: merged.size,
              missingTableNote: computed.missingMaterialTable
                ? tai(
                    'ai.tools.plan.growthMissingTableNote',
                    '（缺少细分素材消耗表，已给出准确 QP/结晶/硬币基线）',
                  )
                : '',
            },
          ),
          data: {
            ...computed,
            items: [...merged.values()],
          },
          ...(computed.missingMaterialTable && targets.length === 0
            ? { missingFields: [`growth_material_table:${servantId || resolvedName}`] }
            : {}),
        };
      }

      return {
        status: 'ok',
        summary: tai('ai.tools.plan.growthSimpleSummary', '{{name}} 养成共涉及 {{count}} 种素材', {
          name: servantName,
          count: merged.size,
        }),
        data: { items: [...merged.values()] },
      };
    },
  });

  registry.register({
    name: 'inventory.allocate',
    label: tai('ai.tools.plan.invAllocLabel', '按优先级分配库存与算缺口'),
    description:
      'Allocate owned inventory deducting reserved amounts and other active plan occupancies; separates currentDeficit from projectedDeficit.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        excludePlanId: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              itemId: { type: 'string' },
              name: { type: 'string' },
              required: { type: 'number' },
              reserved: { type: 'number' },
              confirmedFutureReward: { type: 'number' },
            },
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const excludePlanId = params.excludePlanId ? String(params.excludePlanId) : undefined;
      const inputs = (
        params.items as Array<{
          itemId: string;
          name: string;
          required: number;
          reserved?: number;
          confirmedFutureReward?: number;
        }>
      ).map((item) => ({
        itemId: item.itemId,
        name: item.name,
        owned: snap.inventory[item.itemId]?.quantity ?? null,
        reserved: item.reserved ?? 0,
        occupiedByOtherPlans: deps.planStore.occupiedByOtherPlans(
          ctx.scope,
          item.itemId,
          excludePlanId,
        ),
        required: item.required,
        confirmedFutureReward: item.confirmedFutureReward ?? 0,
      }));
      const results = allocateInventory(inputs);
      const unknownCount = results.filter((r) => r.unknownInventory).length;
      return {
        status: unknownCount > 0 ? 'incomplete' : 'ok',
        summary: tai('ai.tools.plan.invAllocSummary', '完成 {{total}} 项素材分配（未知库存 {{unknown}} 项）', {
          total: results.length,
          unknown: unknownCount,
        }),
        data: { allocations: results },
      };
    },
  });

  registry.register({
    name: 'plans.conflicts',
    label: tai('ai.tools.plan.conflictsLabel', '检查跨计划资源与 AP 冲突'),
    description: 'Detect shared material/lore/AP contention across active plans.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (_params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const active = deps.planStore.list(ctx.scope, 'active');
      const totalByItem = new Map<string, { total: number; plans: string[] }>();
      for (const plan of active) {
        for (const [itemId, qty] of Object.entries(plan.reservedAllocations)) {
          const cur = totalByItem.get(itemId) ?? { total: 0, plans: [] };
          cur.total += qty;
          cur.plans.push(plan.planId);
          totalByItem.set(itemId, cur);
        }
      }
      const conflicts = [...totalByItem.entries()]
        .filter(([itemId, info]) => {
          const owned = snap.inventory[itemId]?.quantity;
          return owned !== null && owned !== undefined && info.total > owned && info.plans.length > 1;
        })
        .map(([itemId, info]) => ({
          itemId,
          requestedTotal: info.total,
          owned: snap.inventory[itemId]?.quantity ?? 0,
          plans: info.plans,
        }));
      return {
        status: 'ok',
        summary:
          conflicts.length > 0
            ? tai('ai.tools.plan.conflictsFound', '发现 {{count}} 项跨计划库存争抢', {
                count: conflicts.length,
              })
            : tai('ai.tools.plan.conflictsNone', '当前无跨计划资源冲突'),
        data: { conflicts },
      };
    },
  });

  registry.register({
    name: 'events.exchange',
    label: tai('ai.tools.plan.exchangeLabel', '比较活动商店兑换优先级'),
    description: 'Recommend exchange priority for active event shop items without performing any in-game exchange.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        eventId: { type: 'string', description: 'Event identifier from calendar.search' },
        deficits: {
          type: 'object',
          description: 'Map of itemId -> remaining deficit count (e.g. { "6505": 20 })',
          additionalProperties: { type: 'number' },
        },
      },
      required: ['eventId'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const dataset = await resolveDataset(ctx.scope.region);
      const ev = dataset.events.find(
        (e) => e.region === ctx.scope.region && e.eventId === String(params.eventId),
      );
      if (!ev) {
        return {
          status: 'failed',
          summary: tai('ai.tools.plan.eventNotFound', '未找到活动 {{eventId}}', {
            eventId: params.eventId,
          }),
        };
      }
      const deficits = (params.deficits as Record<string, number> | undefined) ?? {};
      const ranked = ev.shopItems
        .filter((s) => s.claimed !== true)
        .map((s) => ({
          itemId: s.itemId,
          name: s.name,
          available: s.quantity,
          planDeficit: deficits[s.itemId] ?? 0,
          priority: (deficits[s.itemId] ?? 0) > 0 ? 'high' : 'optional',
        }))
        .sort((a, b) => b.planDeficit - a.planDeficit);
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.plan.exchangeSummary',
          '已排序 {{eventName}} 商店 {{count}} 项兑换建议（仅建议，不自动兑换）',
          { eventName: ev.name, count: ranked.length },
        ),
        data: {
          eventId: ev.eventId,
          questEndAt: ev.endAt,
          exchangeEndAt: ev.exchangeEndAt ?? ev.endAt,
          autoExchanged: false,
          recommendations: ranked,
        },
      };
    },
  });

  registry.register({
    name: 'materials.sources',
    label: tai('ai.tools.plan.matSourcesLabel', '查询素材常驻与活动来源'),
    description: 'List permanent quests and event sources for requested itemIds.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { itemId: { type: 'string', description: 'Material item ID (e.g. "6505")' } },
      required: ['itemId'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const dataset = await resolveDataset(ctx.scope.region);
      const id = String(params.itemId);
      const permanent = dataset.permanentQuests.filter((q) => (q.dropsPerRun[id] ?? 0) > 0);
      const events = dataset.events.filter(
        (e) =>
          e.region === ctx.scope.region &&
          (e.shopItems.some((s) => s.itemId === id) ||
            e.farmingQuests.some((q) => (q.dropsPerRun[id] ?? 0) > 0)),
      );
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.plan.matSourcesSummary',
          '找到 {{permanent}} 个常驻本与 {{events}} 个活动来源',
          { permanent: permanent.length, events: events.length },
        ),
        data: { permanent, events },
      };
    },
  });

  const farmDemandsSchema = {
    type: 'array',
    description: 'Target materials with positive deficit to farm',
    items: {
      type: 'object',
      properties: {
        itemId: { type: 'string', description: 'Material item ID (e.g. "6505")' },
        name: { type: 'string', description: 'Material display name (e.g. "凶骨")' },
        deficit: { type: 'number', description: 'Remaining quantity needed (> 0)' },
      },
      required: ['itemId', 'name', 'deficit'],
      additionalProperties: false,
    },
  };

  const candidatePlansSchema = {
    type: 'array',
    description:
      'Optional candidate farming plans to evaluate on the Time vs. Drop/Bond Pareto frontier using real telemetry (or baseline estimation) and friend support liquidity',
    items: {
      type: 'object',
      properties: {
        planId: { type: 'string' },
        name: { type: 'string' },
        questId: { type: 'string' },
        apCost: { type: 'number' },
        bonusCeCount: { type: 'number' },
        baseDropsPerRun: { type: 'number' },
        dropBonusMultiplier: { type: 'number' },
        boxesPerRun: { type: 'number' },
        bondPerRun: { type: 'number' },
        deviceClass: {
          type: 'string',
          enum: ['windows_emu', 'android_local', 'android_vdisplay'],
        },
        resolvedClassTab: { type: 'string' },
        supportCriteria: { type: 'object', additionalProperties: true },
        estimation: {
          type: 'object',
          properties: {
            turnsPlanned: { type: 'number' },
            skillCount: { type: 'number' },
            orderChangeCount: { type: 'number' },
            npCount: { type: 'number' },
            expectedRefreshSec: { type: 'number' },
            expectedFollowupSec: { type: 'number' },
          },
          additionalProperties: false,
        },
        estimatedUnattendedRate: { type: 'number' },
      },
      required: ['planId', 'name'],
      additionalProperties: true,
    },
  };

  const getTelemetryRuns = (filter?: RunTelemetryFilter): RunBreakdownRecord[] => {
    if (deps.telemetryRunsProvider) return deps.telemetryRunsProvider(filter);
    if (deps.telemetryStore) return deps.telemetryStore.getRuns(filter);
    return [];
  };

  const getLiquidityProfile = (): SupportLiquidityProfile | null => {
    if (deps.liquidityProfileProvider) return deps.liquidityProfileProvider();
    if (deps.telemetryStore) return deps.telemetryStore.getLiquidityProfile();
    return null;
  };

  const farmCompareHandler = async (
    params: Record<string, unknown>,
    ctx: { scope: { profileId: string; region: AiRegion } },
  ): Promise<StructuredToolOutput> => {
    const dataset = await resolveDataset(ctx.scope.region);
    const demands = (params.demands as Array<{ itemId: string; name: string; deficit: number }>) ?? [];
    const comparison = compareFarmingRoutes({
      demands,
      permanentQuests: dataset.permanentQuests,
      events: dataset.events.filter((e) => e.region === ctx.scope.region),
      nowIso: nowIso(),
      deadlineIso: params.deadlineIso ? String(params.deadlineIso) : null,
      onlyToday: Boolean(params.onlyToday),
      dailyApBudget: params.dailyApBudget ? Number(params.dailyApBudget) : 288,
    });

    const sprintHours =
      params.sprintHours !== undefined && Number.isFinite(Number(params.sprintHours))
        ? Math.max(0.25, Number(params.sprintHours))
        : 2;
    const rawDeviceClass = params.deviceClass ? String(params.deviceClass) : undefined;
    const requestedDeviceClass: TelemetryDeviceClass =
      rawDeviceClass === 'windows_emu' ||
      rawDeviceClass === 'android_local' ||
      rawDeviceClass === 'android_vdisplay'
        ? rawDeviceClass
        : 'windows_emu';
    const candidatePlans = Array.isArray(params.candidatePlans)
      ? (params.candidatePlans as FarmCompareCandidatePlanInput[])
      : [];

    let paretoAnalysis: FarmCompareParetoAnalysis | null = null;
    if (candidatePlans.length > 0) {
      const server = normalizeTelemetryServer(ctx.scope.region);
      const liquidityProfile = getLiquidityProfile();
      const scarcityByPlanId = new Map<string, SupportScarcityEstimate | null>();

      const paretoInputs: ParetoPlanInput[] = candidatePlans.map((cand) => {
        const planDeviceClass = cand.deviceClass ?? requestedDeviceClass;
        const planRuns = getTelemetryRuns({
          profileId: ctx.scope.profileId,
          server,
          planId: cand.planId,
          deviceClass: planDeviceClass,
        });
        const summaries = summarizeRunTelemetry(planRuns, { deviceClass: planDeviceClass });
        const telemetrySummary = summaries[0] ?? null;

        let supportEstimate: SupportScarcityEstimate | null = null;
        if (cand.supportCriteria) {
          supportEstimate = estimateSupportScarcity(liquidityProfile, cand.supportCriteria, {
            server,
            profileId: ctx.scope.profileId,
            resolvedClassTab: cand.resolvedClassTab,
          });
        }
        scarcityByPlanId.set(cand.planId, supportEstimate);

        return {
          planId: cand.planId,
          name: cand.name,
          questId: cand.questId ?? null,
          server,
          deviceClass: planDeviceClass,
          apCost: cand.apCost ?? 40,
          bonusCeCount: cand.bonusCeCount,
          baseDropsPerRun: cand.baseDropsPerRun,
          dropBonusMultiplier: cand.dropBonusMultiplier,
          boxesPerRun: cand.boxesPerRun,
          bondPerRun: cand.bondPerRun,
          telemetry: telemetrySummary,
          supportEstimate,
          estimation: cand.estimation,
          estimatedUnattendedRate: cand.estimatedUnattendedRate,
        };
      });

      const pareto = evaluateParetoPlans(paretoInputs, {
        sprintHours,
        defaultDeviceClass: requestedDeviceClass,
      });
      const enrichedPlans: FarmCompareParetoPlanSummary[] = pareto.evaluations.map((ev) => ({
        ...ev,
        amortizedSupportRefreshSec: ev.amortizedRefreshSec,
        supportScarcity: scarcityByPlanId.get(ev.planId) ?? null,
      }));
      const sprintComparison = buildSprintComparison(
        enrichedPlans,
        pareto.bestByThroughputId,
        pareto.bestByDropPerApId,
        sprintHours,
      );

      paretoAnalysis = {
        sprintHours: pareto.sprintHours,
        deviceClass: requestedDeviceClass,
        paretoFrontierIds: pareto.frontierIds,
        dominatedIds: pareto.dominatedIds,
        bestByDropPerApId: pareto.bestByDropPerApId,
        bestByThroughputId: pareto.bestByThroughputId,
        bestByUnattendedId: pareto.bestByUnattendedId,
        plans: enrichedPlans,
        sprintComparison,
      };
    }

    return {
      status: 'ok',
      summary: paretoAnalysis
        ? tai('ai.tools.plan.farmCompareSummary', '已比较 {{count}} 条刷取路线', {
            count: Math.max(comparison.options.length, paretoAnalysis.plans.length),
          })
        : tai('ai.tools.plan.farmCompareSummary', '已比较 {{count}} 条刷取路线', {
            count: comparison.options.length,
          }),
      data: paretoAnalysis
        ? {
            ...comparison,
            paretoFrontierIds: paretoAnalysis.paretoFrontierIds,
            sprintComparison: paretoAnalysis.sprintComparison,
            paretoAnalysis,
          }
        : comparison,
    };
  };

  registry.register({
    name: 'farm.optimize',
    label: tai('ai.tools.plan.farmOptimizeLabel', '求解多素材联合最优刷取路线'),
    description: 'Solve joint-drop farming routes across permanent quests and future events.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        demands: farmDemandsSchema,
        deadlineIso: { type: 'string' },
        onlyToday: { type: 'boolean' },
        dailyApBudget: { type: 'number' },
      },
      required: ['demands'],
      additionalProperties: false,
    },
    execute: farmCompareHandler,
  });

  registry.register({
    name: 'farm.compare',
    label: tai('ai.tools.plan.farmCompareLabel', '对照现在刷、等活动与混合路线'),
    description:
      'Compare farm_now vs wait_event vs hybrid strategies and evaluate candidate farming plans on the Time vs. Drop/Bond Pareto frontier with real telemetry, support liquidity refresh overhead, and sprint yield delta.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        demands: farmDemandsSchema,
        deadlineIso: { type: 'string' },
        onlyToday: { type: 'boolean' },
        dailyApBudget: { type: 'number' },
        sprintHours: {
          type: 'number',
          description: 'Sprint window in hours for Time vs. Drop/Bond Pareto yield projection (default 2)',
        },
        deviceClass: {
          type: 'string',
          enum: ['windows_emu', 'android_local', 'android_vdisplay'],
          description: 'Target device class for telemetry lookup and Pareto baseline',
        },
        candidatePlans: candidatePlansSchema,
      },
      additionalProperties: false,
    },
    execute: farmCompareHandler,
  });

  registry.register({
    name: 'plans.list',
    label: tai('ai.tools.plan.plansListLabel', '列出当前档案长期计划'),
    description: 'List long-term plans for current profile/region.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (_params, ctx): StructuredToolOutput => {
      const plans = deps.planStore.list(ctx.scope);
      return {
        status: 'ok',
        summary: tai('ai.tools.plan.plansListSummary', '共有 {{count}} 份计划', {
          count: plans.length,
        }),
        data: { plans },
      };
    },
  });

  registry.register({
    name: 'plans.read',
    label: tai('ai.tools.plan.plansReadLabel', '读取指定长期计划详情'),
    description: 'Read a specific plan by planId.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { planId: { type: 'string' } },
      required: ['planId'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const plan = deps.planStore.get(String(params.planId), ctx.scope);
      return { status: 'ok', summary: `${plan.title} (v${plan.revision}, ${plan.status})`, data: plan };
    },
  });

  registry.register({
    name: 'plans.draft',
    label: tai('ai.tools.plan.plansDraftLabel', '生成长期计划草稿'),
    description: 'Create an unconfirmed long-term plan draft (does not occupy inventory or activate reminders).',
    effect: 'draft_write',
    allowedScopes: ['chat', 'mcp'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        goals: { type: 'array', items: { type: 'string' } },
        markdownBody: { type: 'string' },
        steps: {
          type: 'array',
          description: 'Ordered plan steps with material demands',
          items: {
            type: 'object',
            properties: {
              stepId: { type: 'string' },
              group: { type: 'string', enum: ['do_now', 'wait_event', 'decide_later'] },
              title: { type: 'string' },
              prerequisiteStepIds: { type: 'array', items: { type: 'string' } },
              questId: { type: 'number' },
              phase: { type: 'number' },
              eventId: { type: 'string' },
              windowStart: { type: 'string' },
              windowEnd: { type: 'string' },
              confidence: {
                type: 'string',
                enum: ['confirmed_region', 'tentative_region', 'inferred_other_region', 'date_unknown'],
              },
              demands: {
                type: 'array',
                description: 'Material demands for this step (use [] if none)',
                items: {
                  type: 'object',
                  properties: {
                    itemId: { type: 'string' },
                    name: { type: 'string' },
                    required: { type: 'number' },
                    confirmedFutureReward: { type: 'number' },
                  },
                  required: ['itemId', 'name', 'required'],
                  additionalProperties: false,
                },
              },
              suggestedRuns: { type: 'number' },
              fallbackRoute: { type: 'string' },
            },
            required: ['stepId', 'group', 'title', 'confidence', 'demands', 'suggestedRuns'],
            additionalProperties: true,
          },
        },
        reservedAllocations: {
          type: 'object',
          description: 'Map of itemId -> reserved count',
          additionalProperties: { type: 'number' },
        },
        deadline: { type: 'string' },
      },
      required: ['title', 'goals', 'steps'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
      const dataset = await resolveDataset(ctx.scope.region);
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const draft = deps.planStore.createDraft({
        scope: ctx.scope,
        title: String(params.title),
        goals: (params.goals as string[]) ?? [],
        deadline: params.deadline ? String(params.deadline) : null,
        snapshotVersion: snap.version,
        dataVersion: dataset.dataVersion,
        markdownBody: String(params.markdownBody ?? ''),
        steps: (params.steps as PlanStep[]) ?? [],
        reservedAllocations: (params.reservedAllocations as Record<string, number>) ?? {},
      });
      const ref = ctx.artifacts.put({
        type: 'FarmPlan',
        scope: ctx.scope,
        summary: tai('ai.tools.plan.plansDraftArtifact', '计划草稿：{{title}}（待玩家确认）', {
          title: draft.title,
        }),
        source: 'plans.draft',
        data: draft,
      });
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.plan.plansDraftSummary',
          '已生成计划草稿 {{planId}}（尚未确认，不占用正式库存、不启用提醒）',
          { planId: draft.planId },
        ),
        data: draft,
        artifactRef: ref.refId,
      };
    },
  });

  registry.register({
    name: 'reminders.preview',
    label: tai('ai.tools.plan.remindersPreviewLabel', '预览计划本地提醒'),
    description: 'Preview reminders that would be scheduled if a plan draft is confirmed.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { planId: { type: 'string' } },
      required: ['planId'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const plan = deps.planStore.get(String(params.planId), ctx.scope);
      return {
        status: 'ok',
        summary: tai('ai.tools.plan.remindersPreviewSummary', '计划「{{title}}」共有 {{count}} 条待确认提醒', {
          title: plan.title,
          count: plan.reminders.length,
        }),
        data: { planId: plan.planId, status: plan.status, reminders: plan.reminders },
      };
    },
  });

  registry.register({
    name: 'plans.recalculate',
    label: tai('ai.tools.plan.recalcLabel', '按最新快照重算计划缺口'),
    description: 'Recalculate deficits for an existing plan excluding its own prior occupancy.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { planId: { type: 'string' } },
      required: ['planId'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const plan = deps.planStore.get(String(params.planId), ctx.scope);
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const allDemands = (plan.steps ?? []).flatMap((s) => (Array.isArray(s.demands) ? s.demands : []));
      const recalculated = allocateInventory(
        allDemands.map((d) => ({
          itemId: d.itemId,
          name: d.name,
          owned: snap.inventory[d.itemId]?.quantity ?? null,
          reserved: 0,
          occupiedByOtherPlans: deps.planStore.occupiedByOtherPlans(ctx.scope, d.itemId, plan.planId),
          required: d.required,
          confirmedFutureReward: d.confirmedFutureReward ?? 0,
        })),
      );
      return {
        status: 'ok',
        summary: tai(
          'ai.tools.plan.recalcSummary',
          '已重算定时计划「{{title}}」的 {{count}} 项素材缺口',
          { title: plan.title, count: recalculated.length },
        ),
        data: { planId: plan.planId, snapshotVersion: snap.version, recalculated },
      };
    },
  });

  // Unified Schedule engine tools (exposing MAA SchedulePolicies to AI Assistant)
  registry.register({
    name: 'schedule.list',
    label: tai('ai.tools.plan.schedListLabel', '查看定时执行策略'),
    description: 'List all configured execution schedules (weekdays, times, enabled state) across instances.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (): StructuredToolOutput => {
      const instances = scheduleAdapter.listInstances();
      const total = instances.reduce((sum, inst) => sum + inst.policies.length, 0);
      const enabled = instances.reduce(
        (sum, inst) => sum + inst.policies.filter((p) => p.enabled).length,
        0,
      );
      return {
        status: 'ok',
        summary: tai('ai.tools.plan.schedListSummary', '共有 {{total}} 条定时策略（已启用 {{enabled}} 条）', {
          total,
          enabled,
        }),
        data: { instances, total, enabled },
      };
    },
  });

  registry.register({
    name: 'schedule.upsert',
    label: tai('ai.tools.plan.schedUpsertLabel', '创建或修改定时任务/定时弹窗提醒'),
    description:
      'Create or update a scheduled policy in the Schedule engine. Supports actionType="run_task" (launch MAA farming) or actionType="notify" (popup + system notification reminder; supports recurring weekdays 0-6 or single oneShotDate YYYY-MM-DD).',
    effect: 'draft_write',
    allowedScopes: ['chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        instanceId: { type: 'string' },
        policyId: { type: 'string' },
        name: { type: 'string' },
        actionType: {
          type: 'string',
          enum: ['run_task', 'notify'],
          description: 'run_task to start a farming task; notify to pop up a reminder notification',
        },
        notificationTitle: { type: 'string', description: 'Popup title when actionType is notify' },
        notificationBody: { type: 'string', description: 'Popup body message when actionType is notify' },
        oneShotDate: {
          type: 'string',
          description: 'Optional YYYY-MM-DD for a one-time reminder (auto-disables after firing)',
        },
        weekdays: { type: 'array', items: { type: 'number' } },
        times: { type: 'array', items: { type: 'string' } },
        enabled: { type: 'boolean' },
      },
      required: ['name', 'times'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const instances = scheduleAdapter.listInstances();
      const targetInstanceId =
        (params.instanceId ? String(params.instanceId) : instances[0]?.instanceId) || 'default';
      const actionType = params.actionType === 'notify' ? 'notify' : 'run_task';
      const oneShotDate =
        typeof params.oneShotDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.oneShotDate.trim())
          ? params.oneShotDate.trim()
          : undefined;
      let rawWeekdays = Array.isArray(params.weekdays)
        ? params.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : [];
      if (rawWeekdays.length === 0 && oneShotDate) {
        const parsed = new Date(`${oneShotDate}T00:00:00`);
        if (!Number.isNaN(parsed.getTime())) {
          rawWeekdays = [parsed.getDay()];
        }
      }
      const rawTimes = Array.isArray(params.times)
        ? params.times.map(String).filter((t) => MINUTE_TIME_RE.test(t))
        : [];
      if ((rawWeekdays.length === 0 && !oneShotDate) || rawTimes.length === 0) {
        return {
          status: 'failed',
          summary: tai(
            'ai.tools.plan.schedInvalidTime',
            '定时策略需要至少一个有效星期 (0-6) 或 oneShotDate (YYYY-MM-DD)，以及至少一个 HH:mm 时间点',
          ),
        };
      }
      const defaultNotifyName = tai('ai.tools.plan.defaultNotifyName', 'AI 定时提醒');
      const defaultPolicyName = tai('ai.tools.plan.defaultPolicyName', 'AI 定时策略');
      const saved = scheduleAdapter.upsertPolicy(targetInstanceId, {
        id: params.policyId ? String(params.policyId) : undefined,
        name: String(params.name).trim() || (actionType === 'notify' ? defaultNotifyName : defaultPolicyName),
        weekdays: rawWeekdays,
        times: rawTimes,
        enabled: params.enabled !== false,
        actionType,
        notificationTitle:
          typeof params.notificationTitle === 'string' && params.notificationTitle.trim()
            ? params.notificationTitle.trim()
            : actionType === 'notify'
              ? String(params.name).trim() || defaultNotifyName
              : undefined,
        notificationBody:
          typeof params.notificationBody === 'string' && params.notificationBody.trim()
            ? params.notificationBody.trim()
            : undefined,
        oneShotDate,
      });
      return {
        status: 'ok',
        summary:
          actionType === 'notify'
            ? tai('ai.tools.plan.schedSavedNotify', '已设置定时弹窗提醒「{{name}}」（{{when}}）', {
                name: saved.name,
                when: `${saved.oneShotDate ? `${saved.oneShotDate} ` : ''}${saved.times.join(', ')}`,
              })
            : tai('ai.tools.plan.schedSavedPolicy', '已保存定时执行策略「{{name}}」（{{times}}）', {
                name: saved.name,
                times: saved.times.join(', '),
              }),
        data: { instanceId: targetInstanceId, policy: saved },
      };
    },
  });

  registry.register({
    name: 'schedule.toggle',
    label: tai('ai.tools.plan.schedToggleLabel', '启停定时执行策略'),
    description: 'Enable or disable an existing scheduled execution policy by policyId.',
    effect: 'draft_write',
    allowedScopes: ['chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        instanceId: { type: 'string' },
        policyId: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['policyId', 'enabled'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const instances = scheduleAdapter.listInstances();
      const targetInstanceId =
        (params.instanceId ? String(params.instanceId) : instances[0]?.instanceId) || 'default';
      const updated = scheduleAdapter.togglePolicy(
        targetInstanceId,
        String(params.policyId),
        Boolean(params.enabled),
      );
      if (!updated) {
        return {
          status: 'failed',
          summary: tai('ai.tools.plan.schedNotFound', '未找到定时策略 {{policyId}}', {
            policyId: params.policyId,
          }),
        };
      }
      return {
        status: 'ok',
        summary: updated.enabled
          ? tai('ai.tools.plan.schedEnabled', '已启用定时策略「{{name}}」', { name: updated.name })
          : tai('ai.tools.plan.schedDisabled', '已停用定时策略「{{name}}」', { name: updated.name }),
        data: { instanceId: targetInstanceId, policy: updated },
      };
    },
  });

  registry.register({
    name: 'schedule.delete',
    label: tai('ai.tools.plan.schedDeleteLabel', '删除定时执行策略'),
    description: 'Delete a scheduled execution policy by policyId.',
    effect: 'draft_write',
    allowedScopes: ['chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        instanceId: { type: 'string' },
        policyId: { type: 'string' },
      },
      required: ['policyId'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const instances = scheduleAdapter.listInstances();
      const targetInstanceId =
        (params.instanceId ? String(params.instanceId) : instances[0]?.instanceId) || 'default';
      const removed = scheduleAdapter.deletePolicy(targetInstanceId, String(params.policyId));
      return removed
        ? {
            status: 'ok',
            summary: tai('ai.tools.plan.schedDeleted', '已删除定时策略 {{policyId}}', {
              policyId: params.policyId,
            }),
            data: { removed: true },
          }
        : {
            status: 'failed',
            summary: tai('ai.tools.plan.schedNotFound', '未找到定时策略 {{policyId}}', {
              policyId: params.policyId,
            }),
          };
    },
  });
}
