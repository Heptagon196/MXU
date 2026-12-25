import type { AiPersistenceAdapter } from './aiPersistence';
import type { ProfileScope } from './types';
import { tai } from './aiLocaleText';

export type ScheduleConfidence =
  | 'confirmed_region'
  | 'tentative_region'
  | 'inferred_other_region'
  | 'date_unknown';

export interface EventScheduleItem {
  eventId: string;
  region: string;
  name: string;
  startAt: string | null;
  endAt: string | null;
  exchangeEndAt?: string | null;
  jpStartAt?: string | null;
  jpEndAt?: string | null;
  raidStartAt?: string | null;
  jpRaidStartAt?: string | null;
  raidQuestCount?: number;
  raidBosses?: string[];
  isPermanent?: boolean;
  eventTags?: string[];
  lotteryMaterials?: string[];
  confidence: ScheduleConfidence;
  sourceRef: string;
  dataVersion: string;
  checkedAt: string;
  inferenceNote?: string;
  openFarmingDifficulties?: string[];
  shopItems: Array<{ itemId: string; name: string; quantity: number; claimed?: boolean | null }>;
  farmingQuests: Array<{
    questId: number;
    phase: number;
    name: string;
    apCost: number;
    sampleCount: number;
    dropsPerRun: Record<string, number>;
    repeatable: boolean;
    routeSupported: boolean;
    waves?: Array<{
      wave: number;
      enemies: Array<{
        name: string;
        hp: number;
        className: string;
        traits?: string[];
      }>;
    }>;
  }>;
}

export interface MaterialDemand {
  itemId: string;
  name: string;
  required: number;
  confirmedFutureReward?: number;
}

export interface InventoryAllocationInput {
  itemId: string;
  name: string;
  owned: number | null;
  reserved: number;
  occupiedByOtherPlans: number;
  required: number;
  confirmedFutureReward?: number;
}

export interface MaterialAllocationResult {
  itemId: string;
  name: string;
  owned: number | null;
  allocatable: number | null;
  /** Immediate deficit BEFORE counting future rewards. */
  currentDeficit: number | null;
  confirmedFutureReward: number;
  /** Projected deficit AFTER subtracting confirmed on-time rewards (separate from currentDeficit). */
  projectedDeficit: number | null;
  unknownInventory: boolean;
}

export interface RouteComparisonOption {
  strategy: 'farm_now' | 'wait_event' | 'hybrid';
  label: string;
  estimatedAp: number;
  estimatedRuns: number;
  savedApVsNow: number;
  waitDays: number;
  latestFallbackDate?: string;
  deadlineRisk: 'none' | 'medium' | 'high' | 'infeasible';
  steps: Array<{
    action: string;
    questId?: number;
    eventId?: string;
    confidence: ScheduleConfidence;
    runs: number;
    ap: number;
    note?: string;
  }>;
}

export type PlanStatus = 'draft' | 'active' | 'paused' | 'completed' | 'archived';

export interface PlanStep {
  stepId: string;
  group: 'do_now' | 'wait_event' | 'decide_later';
  title: string;
  prerequisiteStepIds: string[];
  questId?: number;
  phase?: number;
  eventId?: string;
  windowStart?: string | null;
  windowEnd?: string | null;
  confidence: ScheduleConfidence;
  demands: MaterialDemand[];
  suggestedRuns: number;
  completedEvidence?: string;
  fallbackRoute?: string;
}

export type ReminderEventType =
  | 'event_before_start'
  | 'quest_open'
  | 'exchange_deadline'
  | 'latest_farm_start'
  | 'inventory_reached'
  | 'plan_drift';

export interface PlanReminder {
  reminderId: string;
  dedupeKey: string;
  profileId: string;
  region: string;
  planId: string;
  stepId: string;
  eventType: ReminderEventType;
  triggerAt: string;
  timezone: string;
  sourceVersion: string;
  confidence: ScheduleConfidence;
  /** Predicted schedules must say "复核排期", never "已经开放". */
  message: string;
  status: 'scheduled' | 'notified' | 'missed_in_app' | 'snoozed' | 'cancelled';
  notifiedAt?: string;
}

export interface LongTermPlanRecord {
  planId: string;
  revision: number;
  profileId: string;
  region: string;
  title: string;
  goals: string[];
  deadline?: string | null;
  dailyApBudget: number;
  allowApples: boolean;
  snapshotVersion: number;
  dataVersion: string;
  markdownBody: string;
  status: PlanStatus;
  priority: number;
  reservedAllocations: Record<string, number>;
  steps: PlanStep[];
  reminders: PlanReminder[];
  history: Array<{
    revision: number;
    savedAt: string;
    note: string;
    snapshot: { title: string; markdownBody: string; steps: PlanStep[]; reservedAllocations: Record<string, number> };
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface ChatRecommendation {
  id: string;
  question: string;
  reason: string;
  category: 'active_event_gap' | 'difficulty_compare' | 'plan_next_step' | 'future_schedule' | 'exchange_only' | 'general_onboarding';
  eventId?: string;
  planId?: string;
  dataUpdatedAt?: string;
  staleWarning?: string;
}

/**
 * Pure local inventory allocator.
 * Formula verified against AI-4 spec:
 *   allocatable = max(0, owned - reserved - occupiedByOtherPlans)
 *   currentDeficit = max(0, required - allocatable)
 *   projectedDeficit = max(0, currentDeficit - confirmedFutureReward)
 * Unknown inventory is never coerced to 0.
 */
export function allocateInventory(items: InventoryAllocationInput[]): MaterialAllocationResult[] {
  return items.map((item) => {
    const confirmedReward = Math.max(0, item.confirmedFutureReward ?? 0);
    if (item.owned === null) {
      return {
        itemId: item.itemId,
        name: item.name,
        owned: null,
        allocatable: null,
        currentDeficit: null,
        confirmedFutureReward: confirmedReward,
        projectedDeficit: null,
        unknownInventory: true,
      };
    }
    const allocatable = Math.max(0, item.owned - item.reserved - item.occupiedByOtherPlans);
    const currentDeficit = Math.max(0, item.required - allocatable);
    const projectedDeficit = Math.max(0, currentDeficit - confirmedReward);
    return {
      itemId: item.itemId,
      name: item.name,
      owned: item.owned,
      allocatable,
      currentDeficit,
      confirmedFutureReward: confirmedReward,
      projectedDeficit,
      unknownInventory: false,
    };
  });
}

/**
 * Proactively evaluates permanent free quests, active events, next 90 days, and beyond-90-day high-value events.
 * Respects `onlyToday` and never invents a deadline when none was provided.
 */
export function compareFarmingRoutes(params: {
  demands: Array<{ itemId: string; name: string; deficit: number }>;
  permanentQuests: EventScheduleItem['farmingQuests'];
  events: EventScheduleItem[];
  nowIso: string;
  deadlineIso?: string | null;
  onlyToday?: boolean;
  dailyApBudget?: number;
}): {
  searchedBeyond90Days: boolean;
  fabricatedDeadline: boolean;
  options: RouteComparisonOption[];
} {
  const nowMs = Date.parse(params.nowIso);
  const dayMs = 86_400_000;
  const deadlineMs = params.deadlineIso ? Date.parse(params.deadlineIso) : null;
  const dailyAp = Math.max(1, params.dailyApBudget ?? 288);

  // 1. Compute "farm_now" baseline from repeatable permanent quests (joint drop aware)
  const normalizedDemands = (params.demands ?? [])
    .map((d) => {
      const rec = d as { itemId?: unknown; name?: unknown; deficit?: unknown; required?: unknown; count?: unknown };
      const rawDeficit = Number(rec.deficit ?? rec.required ?? rec.count ?? 0);
      return {
        itemId: String(rec.itemId ?? '').trim(),
        name: String(rec.name ?? rec.itemId ?? '').trim(),
        deficit: Number.isFinite(rawDeficit) ? Math.max(0, rawDeficit) : 0,
      };
    })
    .filter((d) => d.itemId.length > 0 && d.deficit > 0);
  let remainingNow = new Map(normalizedDemands.map((d) => [d.itemId, d.deficit]));
  let nowAp = 0;
  let nowRuns = 0;
  const nowSteps: RouteComparisonOption['steps'] = [];

  for (const demand of normalizedDemands) {
    const rem = remainingNow.get(demand.itemId) ?? 0;
    if (rem <= 0) continue;
    const bestQuest = params.permanentQuests
      .filter((q) => q.repeatable && (q.dropsPerRun[demand.itemId] ?? 0) > 0)
      .sort((a, b) => a.apCost / a.dropsPerRun[demand.itemId] - b.apCost / b.dropsPerRun[demand.itemId])[0];
    if (!bestQuest) continue;
    const rate = bestQuest.dropsPerRun[demand.itemId];
    const runs = Math.ceil(rem / rate);
    const ap = runs * bestQuest.apCost;
    nowRuns += runs;
    nowAp += ap;
    // Joint drops reduce remaining deficit for co-dropped materials
    for (const [matId, dropRate] of Object.entries(bestQuest.dropsPerRun)) {
      if (remainingNow.has(matId)) {
        remainingNow.set(matId, Math.max(0, (remainingNow.get(matId) ?? 0) - Math.floor(runs * dropRate)));
      }
    }
    nowSteps.push({
      action: tai('ai.tools.ltp.permFarmAction', '常驻周回：{{name}}', { name: bestQuest.name }),
      questId: bestQuest.questId,
      confidence: 'confirmed_region',
      runs,
      ap,
      note: tai('ai.tools.ltp.permFarmNote', '样本 {{samples}}，期望 {{rate}}/场', {
        samples: bestQuest.sampleCount,
        rate: rate.toFixed(2),
      }),
    });
  }

  const rollupSteps = (steps: RouteComparisonOption['steps']): { ap: number; runs: number } =>
    steps.reduce(
      (acc, step) => ({
        ap: acc.ap + Math.max(0, Math.round(step.ap)),
        runs: acc.runs + Math.max(0, Math.round(step.runs)),
      }),
      { ap: 0, runs: 0 },
    );

  const nowTotals = rollupSteps(nowSteps);
  nowAp = nowTotals.ap;
  nowRuns = nowTotals.runs;

  const farmNowOption: RouteComparisonOption = {
    strategy: 'farm_now',
    label: tai('ai.tools.ltp.strategyFarmNow', '现在刷常驻'),
    estimatedAp: nowAp,
    estimatedRuns: nowRuns,
    savedApVsNow: 0,
    waitDays: 0,
    deadlineRisk:
      deadlineMs !== null && nowAp > ((deadlineMs - nowMs) / dayMs) * dailyAp ? 'high' : 'none',
    steps: nowSteps,
  };

  if (params.onlyToday) {
    return {
      searchedBeyond90Days: false,
      fabricatedDeadline: false,
      options: [farmNowOption],
    };
  }

  // 2. Proactively scan active, <=90d, and >90d events
  let searchedBeyond90Days = false;
  const relevantEvents = params.events.filter((ev) => {
    const startMs = ev.startAt ? Date.parse(ev.startAt) : null;
    const endMs = ev.endAt ? Date.parse(ev.endAt) : null;
    if (endMs !== null && endMs < nowMs) return false; // Expired
    if (deadlineMs !== null && startMs !== null && startMs > deadlineMs) return false; // Past deadline
    if (startMs !== null && startMs - nowMs > 90 * dayMs) {
      searchedBeyond90Days = true;
    }
    const coversShop = ev.shopItems.some((s) =>
      normalizedDemands.some((d) => d.itemId === s.itemId && d.deficit > 0),
    );
    const coversFarm = ev.farmingQuests.some(
      (q) => q.repeatable && normalizedDemands.some((d) => (q.dropsPerRun[d.itemId] ?? 0) > 0),
    );
    return coversShop || coversFarm;
  });

  if (relevantEvents.length === 0) {
    return {
      searchedBeyond90Days,
      fabricatedDeadline: false,
      options: [farmNowOption],
    };
  }

  // Build wait_event & hybrid routes using best relevant events
  const waitSteps: RouteComparisonOption['steps'] = [];
  let waitAp = 0;
  let waitRuns = 0;
  let maxWaitDays = 0;
  const remainingWait = new Map(normalizedDemands.map((d) => [d.itemId, d.deficit]));

  for (const ev of relevantEvents) {
    const startMs = ev.startAt ? Date.parse(ev.startAt) : nowMs;
    const waitDays = Math.max(0, Math.ceil((startMs - nowMs) / dayMs));
    let eventUsed = false;

    for (const shop of ev.shopItems) {
      const rem = remainingWait.get(shop.itemId) ?? 0;
      if (rem > 0 && shop.claimed !== true) {
        const take = Math.min(rem, shop.quantity);
        remainingWait.set(shop.itemId, rem - take);
        eventUsed = true;
        // Shop exchange approximates ~120 AP per 10 items
        const apEst = Math.round(take * 12);
        const shopRuns = Math.ceil(apEst / 40);
        waitAp += apEst;
        waitRuns += shopRuns;
        waitSteps.push({
          action: tai('ai.tools.ltp.eventShopAction', '{{eventName}} 商店兑换 {{itemName}} ×{{count}}', {
            eventName: ev.name,
            itemName: shop.name,
            count: take,
          }),
          eventId: ev.eventId,
          confidence: ev.confidence,
          runs: shopRuns,
          ap: apEst,
          note:
            ev.inferenceNote ??
            tai('ai.tools.ltp.confidenceNote', '档期可信度：{{confidence}}', {
              confidence: ev.confidence,
            }),
        });
      }
    }

    for (const demand of normalizedDemands) {
      const rem = remainingWait.get(demand.itemId) ?? 0;
      if (rem <= 0) continue;
      const bestEventQuest = ev.farmingQuests
        .filter((q) => q.repeatable && (q.dropsPerRun[demand.itemId] ?? 0) > 0)
        .sort((a, b) => a.apCost / a.dropsPerRun[demand.itemId] - b.apCost / b.dropsPerRun[demand.itemId])[0];
      if (!bestEventQuest) continue;
      const rate = bestEventQuest.dropsPerRun[demand.itemId];
      const runs = Math.ceil(rem / rate);
      const ap = runs * bestEventQuest.apCost;
      waitRuns += runs;
      waitAp += ap;
      remainingWait.set(demand.itemId, 0);
      eventUsed = true;
      waitSteps.push({
        action: tai('ai.tools.ltp.eventFarmAction', '{{eventName}} 周回：{{questName}}', {
          eventName: ev.name,
          questName: bestEventQuest.name,
        }),
        eventId: ev.eventId,
        questId: bestEventQuest.questId,
        confidence: ev.confidence,
        runs,
        ap,
      });
    }

    if (eventUsed) {
      maxWaitDays = Math.max(maxWaitDays, waitDays);
    }
  }

  // Fallback permanent farming for any material still uncovered by events
  for (const demand of normalizedDemands) {
    const rem = remainingWait.get(demand.itemId) ?? 0;
    if (rem <= 0) continue;
    const perm = params.permanentQuests.find(
      (q) => q.repeatable && (q.dropsPerRun[demand.itemId] ?? 0) > 0,
    );
    if (perm) {
      const runs = Math.ceil(rem / perm.dropsPerRun[demand.itemId]);
      const ap = runs * perm.apCost;
      waitRuns += runs;
      waitAp += ap;
      waitSteps.push({
        action: tai('ai.tools.ltp.permSupplementAction', '常驻补缺：{{name}}', { name: perm.name }),
        questId: perm.questId,
        confidence: 'confirmed_region',
        runs,
        ap,
      });
    }
  }

  const waitTotals = rollupSteps(waitSteps);
  waitAp = waitTotals.ap;
  waitRuns = waitTotals.runs;

  const waitOption: RouteComparisonOption = {
    strategy: 'wait_event',
    label: tai('ai.tools.ltp.strategyWaitEvent', '等活动优先'),
    estimatedAp: waitAp,
    estimatedRuns: waitRuns,
    savedApVsNow: Math.max(0, nowAp - waitAp),
    waitDays: maxWaitDays,
    latestFallbackDate:
      deadlineMs !== null
        ? new Date(Math.max(nowMs, deadlineMs - Math.ceil(nowAp / dailyAp) * dayMs)).toISOString().slice(0, 10)
        : undefined,
    deadlineRisk: maxWaitDays > 60 && deadlineMs !== null ? 'medium' : 'none',
    steps: waitSteps,
  };

  // Build self-consistent hybrid route: leverage near-term events (<=30d wait) and farm remaining
  // deficits immediately on permanent quests so hybrid totals ALWAYS equal the sum of its steps.
  const hybridSteps: RouteComparisonOption['steps'] = [];
  const remainingHybrid = new Map(normalizedDemands.map((d) => [d.itemId, d.deficit]));
  let hybridWaitDays = 0;

  const nearEvents = relevantEvents.filter((ev) => {
    const startMs = ev.startAt ? Date.parse(ev.startAt) : nowMs;
    const wDays = Math.max(0, Math.ceil((startMs - nowMs) / dayMs));
    return wDays <= 30;
  });

  for (const ev of nearEvents) {
    const startMs = ev.startAt ? Date.parse(ev.startAt) : nowMs;
    const wDays = Math.max(0, Math.ceil((startMs - nowMs) / dayMs));
    let usedEv = false;
    for (const shop of ev.shopItems) {
      const rem = remainingHybrid.get(shop.itemId) ?? 0;
      if (rem > 0 && shop.claimed !== true) {
        const take = Math.min(rem, shop.quantity);
        remainingHybrid.set(shop.itemId, rem - take);
        usedEv = true;
        const apEst = Math.round(take * 12);
        const shopRuns = Math.ceil(apEst / 40);
        hybridSteps.push({
          action: tai('ai.tools.ltp.eventShopAction', '{{eventName}} 商店兑换 {{itemName}} ×{{count}}', {
            eventName: ev.name,
            itemName: shop.name,
            count: take,
          }),
          eventId: ev.eventId,
          confidence: ev.confidence,
          runs: shopRuns,
          ap: apEst,
          note:
            ev.inferenceNote ??
            tai('ai.tools.ltp.confidenceNote', '档期可信度：{{confidence}}', {
              confidence: ev.confidence,
            }),
        });
      }
    }
    for (const demand of normalizedDemands) {
      const rem = remainingHybrid.get(demand.itemId) ?? 0;
      if (rem <= 0) continue;
      const bestEventQuest = ev.farmingQuests
        .filter((q) => q.repeatable && (q.dropsPerRun[demand.itemId] ?? 0) > 0)
        .sort((a, b) => a.apCost / a.dropsPerRun[demand.itemId] - b.apCost / b.dropsPerRun[demand.itemId])[0];
      if (!bestEventQuest) continue;
      const rate = bestEventQuest.dropsPerRun[demand.itemId];
      const runs = Math.ceil(rem / rate);
      const ap = runs * bestEventQuest.apCost;
      remainingHybrid.set(demand.itemId, 0);
      usedEv = true;
      hybridSteps.push({
        action: tai('ai.tools.ltp.eventFarmAction', '{{eventName}} 周回：{{questName}}', {
          eventName: ev.name,
          questName: bestEventQuest.name,
        }),
        eventId: ev.eventId,
        questId: bestEventQuest.questId,
        confidence: ev.confidence,
        runs,
        ap,
      });
    }
    if (usedEv) {
      hybridWaitDays = Math.max(hybridWaitDays, wDays);
    }
  }

  // Farm remaining deficits (uncovered or only covered by >30d future events) immediately on permanent quests
  for (const demand of normalizedDemands) {
    const rem = remainingHybrid.get(demand.itemId) ?? 0;
    if (rem <= 0) continue;
    const perm = params.permanentQuests
      .filter((q) => q.repeatable && (q.dropsPerRun[demand.itemId] ?? 0) > 0)
      .sort((a, b) => a.apCost / a.dropsPerRun[demand.itemId] - b.apCost / b.dropsPerRun[demand.itemId])[0];
    if (perm) {
      const rate = perm.dropsPerRun[demand.itemId];
      const runs = Math.ceil(rem / rate);
      const ap = runs * perm.apCost;
      for (const [matId, dropRate] of Object.entries(perm.dropsPerRun)) {
        if (remainingHybrid.has(matId)) {
          remainingHybrid.set(
            matId,
            Math.max(0, (remainingHybrid.get(matId) ?? 0) - Math.floor(runs * dropRate)),
          );
        }
      }
      hybridSteps.push({
        action: tai('ai.tools.ltp.permSupplementAction', '常驻补缺：{{name}}', { name: perm.name }),
        questId: perm.questId,
        confidence: 'confirmed_region',
        runs,
        ap,
      });
    }
  }

  const resolvedHybridSteps = hybridSteps.length > 0 ? hybridSteps : [...waitSteps];
  const hybridTotals = rollupSteps(resolvedHybridSteps);

  const hybridOption: RouteComparisonOption = {
    strategy: 'hybrid',
    label: tai('ai.tools.ltp.strategyHybrid', '混合路线（先刷无活动覆盖项 + 等活动）'),
    estimatedAp: hybridTotals.ap,
    estimatedRuns: hybridTotals.runs,
    savedApVsNow: Math.max(0, nowAp - hybridTotals.ap),
    waitDays: hybridSteps.length > 0 ? hybridWaitDays : maxWaitDays,
    latestFallbackDate: waitOption.latestFallbackDate,
    deadlineRisk: 'none',
    steps: resolvedHybridSteps,
  };

  return {
    searchedBeyond90Days,
    fabricatedDeadline: false,
    options: [farmNowOption, waitOption, hybridOption],
  };
}

/**
 * Pure local zero-LLM recommendation generator for entering Chat.
 * Strictly zero model calls, zero network calls, zero scans, zero screenshots.
 */
export function generateLocalChatRecommendations(params: {
  scope: ProfileScope;
  nowIso: string;
  events: EventScheduleItem[];
  plans: LongTermPlanRecord[];
  dataUpdatedAt?: string;
  maxCount?: number;
  offset?: number;
  dismissedIds?: ReadonlySet<string>;
}): ChatRecommendation[] {
  const nowMs = Date.parse(params.nowIso);
  const maxCount = Math.min(4, Math.max(1, params.maxCount ?? 4));
  const regionEvents = params.events.filter((e) => e.region === params.scope.region);
  const activePlans = params.plans.filter(
    (p) => p.profileId === params.scope.profileId && p.region === params.scope.region && p.status === 'active',
  );
  const staleWarning =
    params.dataUpdatedAt && nowMs - Date.parse(params.dataUpdatedAt) > 14 * 86_400_000
      ? tai('ai.tools.ltp.staleEventData', '本地活动资料上次更新于 {{date}}', {
          date: params.dataUpdatedAt.slice(0, 10),
        })
      : undefined;

  const pool: ChatRecommendation[] = [];
  const mergedKeys = new Set<string>();

  for (const ev of regionEvents) {
    const startMs = ev.startAt ? Date.parse(ev.startAt) : null;
    const endMs = ev.endAt ? Date.parse(ev.endAt) : null;
    const exEndMs = ev.exchangeEndAt ? Date.parse(ev.exchangeEndAt) : null;
    const isRunning = startMs !== null && startMs <= nowMs && (endMs === null || nowMs <= endMs);
    const inExchangeOnly = endMs !== null && nowMs > endMs && exEndMs !== null && nowMs <= exEndMs;

    if (inExchangeOnly) {
      pool.push({
        id: `rec_exchange_${ev.eventId}`,
        category: 'exchange_only',
        eventId: ev.eventId,
        question: tai(
          'ai.tools.ltp.recExchangeQ',
          '{{eventName}} 已进入兑换期，按我的长期计划应该先换哪些素材？',
          { eventName: ev.name },
        ),
        reason: tai('ai.tools.ltp.recExchangeReason', '活动关卡已结束，兑换截止 {{date}}', {
          date: ev.exchangeEndAt?.slice(0, 10) ?? '',
        }),
        dataUpdatedAt: params.dataUpdatedAt,
        staleWarning,
      });
      continue;
    }

    if (!isRunning) continue;

    // 1. Active event shop matches active plan deficits (deduplicated per event+plan)
    for (const plan of activePlans) {
      const neededIds = new Set(
        (plan.steps ?? []).flatMap((s) => (Array.isArray(s.demands) ? s.demands : []).map((d) => d.itemId)),
      );
      const hits = ev.shopItems.filter((item) => neededIds.has(item.itemId) && item.claimed !== true);
      if (hits.length > 0) {
        const mergeKey = `${ev.eventId}:${plan.planId}`;
        if (!mergedKeys.has(mergeKey)) {
          mergedKeys.add(mergeKey);
          pool.push({
            id: `rec_ev_plan_${ev.eventId}_${plan.planId}`,
            category: 'active_event_gap',
            eventId: ev.eventId,
            planId: plan.planId,
            question: tai(
              'ai.tools.ltp.recGapQ',
              '这次「{{eventName}}」能解决「{{planTitle}}」的哪些材料缺口？',
              { eventName: ev.name, planTitle: plan.title },
            ),
            reason: tai(
              'ai.tools.ltp.recGapReason',
              '商店包含 {{items}}（未确认已兑换项将标注待核实）',
              { items: hits.map((h) => h.name).join('、') },
            ),
            dataUpdatedAt: params.dataUpdatedAt,
            staleWarning,
          });
        }
      }
    }

    // 2. Compare 90+ vs 90++ ONLY when both difficulties are open
    const diffs = ev.openFarmingDifficulties ?? [];
    if (diffs.includes('90+') && diffs.includes('90++')) {
      pool.push({
        id: `rec_diff_${ev.eventId}`,
        category: 'difficulty_compare',
        eventId: ev.eventId,
        question: tai(
          'ai.tools.ltp.recDiffQ',
          '按我的队伍和加成，「{{eventName}}」的 90+ 和 90++ 刷哪个更划算？',
          { eventName: ev.name },
        ),
        reason: tai(
          'ai.tools.ltp.recDiffReason',
          '90+ 与 90++ 均已开放，可结合加成礼装与练度评估（未确认解锁时将标注）',
        ),
        dataUpdatedAt: params.dataUpdatedAt,
        staleWarning,
      });
    }
  }

  // 3. Active plan next step
  for (const plan of activePlans) {
    pool.push({
      id: `rec_plan_next_${plan.planId}`,
      category: 'plan_next_step',
      planId: plan.planId,
      question: tai(
        'ai.tools.ltp.recPlanNextQ',
        '「{{planTitle}}」还差哪些材料？现在刷还是等下次活动？',
        { planTitle: plan.title },
      ),
      reason: tai('ai.tools.ltp.recPlanNextReason', '来自已确认的长期计划下一步'),
      dataUpdatedAt: params.dataUpdatedAt,
      staleWarning,
    });
  }

  // 4. Future schedule or general onboarding fallbacks
  pool.push({
    id: 'rec_future_events',
    category: 'future_schedule',
    question: tai('ai.tools.ltp.recFutureQ', '看看未来几个月有什么值得提前留体力的活动'),
    reason: staleWarning ?? tai('ai.tools.ltp.recFutureReason', '依据当前区服排期资料检索未来活动'),
    dataUpdatedAt: params.dataUpdatedAt,
    staleWarning,
  });

  if (activePlans.length === 0) {
    pool.push(
      {
        id: 'rec_onboard_growth',
        category: 'general_onboarding',
        question: tai('ai.tools.ltp.recOnboardGrowthQ', '我想养一个从者，帮我算算先刷什么'),
        reason: tai('ai.tools.ltp.recOnboardGrowthReason', '通用入口（不会预设持有从者或自动扫描）'),
      },
      {
        id: 'rec_onboard_guide',
        category: 'general_onboarding',
        question: tai('ai.tools.ltp.recOnboardGuideQ', '用这张攻略图帮我配队'),
        reason: tai('ai.tools.ltp.recOnboardGuideReason', '支持导入编队截图并按实际账号复算'),
      },
    );
  }

  const filtered = pool.filter((r) => !params.dismissedIds?.has(r.id));
  if (filtered.length === 0) return [];
  const offset = (params.offset ?? 0) % filtered.length;
  const rotated = [...filtered.slice(offset), ...filtered.slice(0, offset)];
  return rotated.slice(0, maxCount);
}

/**
 * Profile-isolated store for Long-Term Plans, versions, occupancy accounting, and local reminders.
 */
export class LongTermPlanStore {
  private readonly plans = new Map<string, LongTermPlanRecord>();
  private persistence: AiPersistenceAdapter | null = null;
  private seq = 0;

  constructor(options?: { persistence?: AiPersistenceAdapter | null }) {
    this.persistence = options?.persistence ?? null;
  }

  attachPersistence(adapter: AiPersistenceAdapter | null): void {
    this.persistence = adapter;
  }

  async hydrateFromPersistence(scope: ProfileScope): Promise<number> {
    if (!this.persistence) return 0;
    const raw = await this.persistence.loadNamespace(scope, 'plans');
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw) as { version?: number; plans?: LongTermPlanRecord[] };
      if (parsed.version !== 1 || !Array.isArray(parsed.plans)) return 0;
      let count = 0;
      for (const p of parsed.plans) {
        if (p.profileId !== scope.profileId || p.region !== scope.region) continue;
        if (!this.plans.has(p.planId)) {
          this.plans.set(p.planId, structuredClone(p));
          count += 1;
        }
      }
      return count;
    } catch {
      return 0;
    }
  }

  exportForSync(scope: ProfileScope): LongTermPlanRecord[] {
    return this.list(scope);
  }

  applySyncedPlans(scope: ProfileScope, incoming: LongTermPlanRecord[]): void {
    for (const [id, p] of [...this.plans.entries()]) {
      if (p.profileId === scope.profileId && p.region === scope.region) {
        this.plans.delete(id);
      }
    }
    for (const p of incoming) {
      if (p.profileId !== scope.profileId || p.region !== scope.region) continue;
      this.plans.set(p.planId, structuredClone(p));
    }
    this.persistScope(scope);
  }

  private persistScope(scope: ProfileScope): void {
    if (!this.persistence) return;
    const list = [...this.plans.values()].filter(
      (p) => p.profileId === scope.profileId && p.region === scope.region,
    );
    void this.persistence
      .saveNamespace(scope, 'plans', JSON.stringify({ version: 1, plans: list }))
      .catch(() => {});
  }

  private normalizeSteps(steps: PlanStep[] | undefined): PlanStep[] {
    if (!Array.isArray(steps)) return [];
    return steps.map((step, idx) => ({
      ...structuredClone(step),
      stepId: step?.stepId ? String(step.stepId) : `step_${idx + 1}`,
      group:
        step?.group === 'wait_event' || step?.group === 'decide_later'
          ? step.group
          : 'do_now',
      title: step?.title ? String(step.title) : `Step ${idx + 1}`,
      prerequisiteStepIds: Array.isArray(step?.prerequisiteStepIds) ? [...step.prerequisiteStepIds] : [],
      confidence: step?.confidence ?? 'date_unknown',
      demands: Array.isArray(step?.demands)
        ? step.demands
            .filter((d): d is MaterialDemand => Boolean(d && d.itemId))
            .map((d) => ({
              itemId: String(d.itemId),
              name: String(d.name ?? d.itemId),
              required: Number.isFinite(Number(d.required)) ? Number(d.required) : 0,
              ...(d.confirmedFutureReward !== undefined
                ? { confirmedFutureReward: Number(d.confirmedFutureReward) || 0 }
                : {}),
            }))
        : [],
      suggestedRuns: Number.isFinite(Number(step?.suggestedRuns)) ? Number(step.suggestedRuns) : 0,
    }));
  }

  createDraft(params: {
    scope: ProfileScope;
    title: string;
    goals: string[];
    deadline?: string | null;
    dailyApBudget?: number;
    allowApples?: boolean;
    snapshotVersion: number;
    dataVersion: string;
    markdownBody: string;
    steps: PlanStep[];
    reservedAllocations?: Record<string, number>;
    priority?: number;
    timezone?: string;
  }): LongTermPlanRecord {
    const now = new Date().toISOString();
    const planId = `plan_${++this.seq}`;
    const normalizedSteps = this.normalizeSteps(params.steps);
    const reminders = this.buildRemindersForSteps({
      profileId: params.scope.profileId,
      region: params.scope.region,
      planId,
      sourceVersion: params.dataVersion,
      timezone: params.timezone ?? 'Asia/Shanghai',
      steps: normalizedSteps,
    });

    const record: LongTermPlanRecord = {
      planId,
      revision: 1,
      profileId: params.scope.profileId,
      region: params.scope.region,
      title: params.title,
      goals: [...params.goals],
      deadline: params.deadline ?? null,
      dailyApBudget: params.dailyApBudget ?? 288,
      allowApples: Boolean(params.allowApples),
      snapshotVersion: params.snapshotVersion,
      dataVersion: params.dataVersion,
      markdownBody: params.markdownBody,
      status: 'draft', // Drafts never occupy inventory or fire reminders until confirmed
      priority: params.priority ?? 10,
      reservedAllocations: { ...(params.reservedAllocations ?? {}) },
      steps: structuredClone(normalizedSteps),
      reminders,
      history: [
        {
          revision: 1,
          savedAt: now,
          note: 'Initial draft',
          snapshot: {
            title: params.title,
            markdownBody: params.markdownBody,
            steps: structuredClone(normalizedSteps),
            reservedAllocations: { ...(params.reservedAllocations ?? {}) },
          },
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    this.plans.set(planId, record);
    this.persistScope(params.scope);
    return structuredClone(record);
  }

  /** Confirm a draft into an active formal plan. Rejecting a draft keeps formal plans untouched. */
  confirmPlan(planId: string, scope: ProfileScope): LongTermPlanRecord {
    const plan = this.requirePlan(planId, scope);
    plan.status = 'active';
    plan.updatedAt = new Date().toISOString();
    this.persistScope(scope);
    return structuredClone(plan);
  }

  rejectDraft(planId: string, scope: ProfileScope): boolean {
    const plan = this.requirePlan(planId, scope);
    if (plan.status !== 'draft') {
      throw new Error('Only unconfirmed drafts can be rejected without archiving');
    }
    return this.plans.delete(planId);
  }

  /**
   * Update plan text or steps. Pure prose edits keep existing reminder dedupe keys (no duplicate notifications);
   * schedule changes cancel stale reminders and schedule updated ones.
   */
  updatePlan(params: {
    planId: string;
    scope: ProfileScope;
    expectedRevision: number;
    title?: string;
    markdownBody?: string;
    steps?: PlanStep[];
    reservedAllocations?: Record<string, number>;
    note?: string;
    timezone?: string;
  }): LongTermPlanRecord {
    const plan = this.requirePlan(params.planId, params.scope);
    if (plan.revision !== params.expectedRevision) {
      throw new Error(`PLAN_REVISION_CONFLICT: expected ${params.expectedRevision}, actual ${plan.revision}`);
    }
    const now = new Date().toISOString();
    if (params.title !== undefined) plan.title = params.title;
    if (params.markdownBody !== undefined) plan.markdownBody = params.markdownBody;
    if (params.reservedAllocations !== undefined) {
      plan.reservedAllocations = { ...params.reservedAllocations };
    }
    if (params.steps !== undefined) {
      plan.steps = this.normalizeSteps(params.steps);
      const nextReminders = this.buildRemindersForSteps({
        profileId: plan.profileId,
        region: plan.region,
        planId: plan.planId,
        sourceVersion: plan.dataVersion,
        timezone: params.timezone ?? 'Asia/Shanghai',
        steps: plan.steps,
      });
      const nextKeys = new Set(nextReminders.map((r) => r.dedupeKey));
      // Cancel obsolete reminders (e.g., rescheduled event window) and keep already-notified matching keys
      const merged: PlanReminder[] = [];
      for (const old of plan.reminders) {
        if (!nextKeys.has(old.dedupeKey)) {
          merged.push({ ...old, status: 'cancelled' });
        } else {
          merged.push(old);
        }
      }
      const existingKeys = new Set(plan.reminders.map((r) => r.dedupeKey));
      for (const nr of nextReminders) {
        if (!existingKeys.has(nr.dedupeKey)) {
          merged.push(nr);
        }
      }
      plan.reminders = merged;
    }

    plan.revision += 1;
    plan.updatedAt = now;
    plan.history.push({
      revision: plan.revision,
      savedAt: now,
      note: params.note ?? `Updated to rev ${plan.revision}`,
      snapshot: {
        title: plan.title,
        markdownBody: plan.markdownBody,
        steps: structuredClone(plan.steps),
        reservedAllocations: { ...plan.reservedAllocations },
      },
    });
    this.persistScope(params.scope);
    return structuredClone(plan);
  }

  rollback(planId: string, scope: ProfileScope, targetRevision: number): LongTermPlanRecord {
    const plan = this.requirePlan(planId, scope);
    const entry = plan.history.find((h) => h.revision === targetRevision);
    if (!entry) throw new Error(`PLAN_HISTORY_NOT_FOUND: rev ${targetRevision}`);
    return this.updatePlan({
      planId,
      scope,
      expectedRevision: plan.revision,
      title: entry.snapshot.title,
      markdownBody: entry.snapshot.markdownBody,
      steps: entry.snapshot.steps,
      reservedAllocations: entry.snapshot.reservedAllocations,
      note: `Rollback to rev ${targetRevision}`,
    });
  }

  setStatus(
    planId: string,
    scope: ProfileScope,
    status: 'active' | 'paused' | 'completed' | 'archived',
  ): LongTermPlanRecord {
    const plan = this.requirePlan(planId, scope);
    plan.status = status;
    plan.updatedAt = new Date().toISOString();
    if (status === 'completed' || status === 'archived') {
      plan.reservedAllocations = {};
      plan.reminders = plan.reminders.map((r) => ({ ...r, status: 'cancelled' }));
    }
    this.persistScope(scope);
    return structuredClone(plan);
  }

  deletePlan(planId: string, scope: ProfileScope): boolean {
    const plan = this.requirePlan(planId, scope);
    plan.reservedAllocations = {};
    plan.reminders = plan.reminders.map((r) => ({ ...r, status: 'cancelled' }));
    const deleted = this.plans.delete(planId);
    if (deleted) this.persistScope(scope);
    return deleted;
  }

  /** Total inventory occupied by OTHER active plans (excluding draft/archived/completed and selfPlanId). */
  occupiedByOtherPlans(scope: ProfileScope, itemId: string, excludePlanId?: string): number {
    let sum = 0;
    for (const plan of this.plans.values()) {
      if (plan.profileId !== scope.profileId || plan.region !== scope.region) continue;
      if (plan.status !== 'active') continue;
      if (excludePlanId && plan.planId === excludePlanId) continue;
      sum += plan.reservedAllocations[itemId] ?? 0;
    }
    return sum;
  }

  /**
   * Evaluate due reminders on startup/poll.
   * When system notifications are denied (e.g., Android without permission) or device was offline,
   * records them as `missed_in_app` so the player sees them in-app without losing alerts.
   */
  evaluateReminders(
    scope: ProfileScope,
    nowIso: string,
    systemNotificationPermitted: boolean,
  ): { dispatched: PlanReminder[]; missedInApp: PlanReminder[] } {
    const nowMs = Date.parse(nowIso);
    const dispatched: PlanReminder[] = [];
    const missedInApp: PlanReminder[] = [];

    for (const plan of this.plans.values()) {
      if (plan.profileId !== scope.profileId || plan.region !== scope.region) continue;
      if (plan.status !== 'active') continue;
      for (const rem of plan.reminders) {
        if (rem.status !== 'scheduled') continue;
        const trigMs = Date.parse(rem.triggerAt);
        if (!Number.isFinite(trigMs) || trigMs > nowMs) continue;
        if (systemNotificationPermitted) {
          rem.status = 'notified';
          rem.notifiedAt = nowIso;
          dispatched.push(structuredClone(rem));
        } else {
          rem.status = 'missed_in_app';
          missedInApp.push(structuredClone(rem));
        }
      }
    }
    return { dispatched, missedInApp };
  }

  exportMarkdown(planId: string, scope: ProfileScope): string {
    const plan = this.requirePlan(planId, scope);
    const lines = [
      `# ${plan.title}`,
      '',
      tai('ai.tools.ltp.exportScope', '- 档案 / 区服：{{profileId}} / {{region}}', {
        profileId: plan.profileId,
        region: plan.region,
      }),
      tai('ai.tools.ltp.exportStatus', '- 状态：{{status}} (v{{revision}})', {
        status: plan.status,
        revision: plan.revision,
      }),
      tai('ai.tools.ltp.exportDeadline', '- 截止时间：{{deadline}}', {
        deadline: plan.deadline ?? tai('ai.tools.ltp.noDeadline', '未设期限'),
      }),
      tai('ai.tools.ltp.exportDailyAp', '- 每日 AP 预算：{{ap}}（{{apples}}）', {
        ap: plan.dailyApBudget,
        apples: plan.allowApples
          ? tai('ai.tools.ltp.allowApples', '允许吃苹果')
          : tai('ai.tools.ltp.noApples', '不吃苹果'),
      }),
      '',
      tai('ai.tools.ltp.exportNotesHeading', '## 说明'),
      plan.markdownBody,
      '',
      tai('ai.tools.ltp.exportStepsHeading', '## 步骤'),
      ...plan.steps.map((s) =>
        tai(
          'ai.tools.ltp.exportStepLine',
          '- [{{group}}] {{title}}（建议 {{runs}} 场，可信度：{{confidence}}{{windowSuffix}}）',
          {
            group: s.group,
            title: s.title,
            runs: s.suggestedRuns,
            confidence: s.confidence,
            windowSuffix: s.windowStart
              ? tai('ai.tools.ltp.exportWindowSuffix', '，窗口：{{window}}', {
                  window: s.windowStart,
                })
              : '',
          },
        ),
      ),
    ];
    return lines.join('\n');
  }

  list(scope: ProfileScope, statusFilter?: PlanStatus): LongTermPlanRecord[] {
    return [...this.plans.values()]
      .filter(
        (p) =>
          p.profileId === scope.profileId &&
          p.region === scope.region &&
          (!statusFilter || p.status === statusFilter),
      )
      .sort((a, b) => a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt))
      .map((p) => structuredClone(p));
  }

  get(planId: string, scope: ProfileScope): LongTermPlanRecord {
    return structuredClone(this.requirePlan(planId, scope));
  }

  private requirePlan(planId: string, scope: ProfileScope): LongTermPlanRecord {
    const plan = this.plans.get(planId);
    if (!plan) throw new Error(`PLAN_NOT_FOUND: ${planId}`);
    if (plan.profileId !== scope.profileId || plan.region !== scope.region) {
      throw new Error(`PLAN_SCOPE_DENIED: ${planId}`);
    }
    return plan;
  }

  private buildRemindersForSteps(params: {
    profileId: string;
    region: string;
    planId: string;
    sourceVersion: string;
    timezone: string;
    steps: PlanStep[];
  }): PlanReminder[] {
    const reminders: PlanReminder[] = [];
    for (const step of params.steps) {
      if (!step.windowStart) continue;
      const isPredicted =
        step.confidence === 'inferred_other_region' ||
        step.confidence === 'tentative_region' ||
        step.confidence === 'date_unknown';
      const eventType: ReminderEventType = 'quest_open';
      const dedupeKey = `${params.profileId}:${params.planId}:${step.stepId}:${eventType}:${step.windowStart}`;
      reminders.push({
        reminderId: `rem_${params.planId}_${step.stepId}`,
        dedupeKey,
        profileId: params.profileId,
        region: params.region,
        planId: params.planId,
        stepId: step.stepId,
        eventType,
        triggerAt: step.windowStart,
        timezone: params.timezone,
        sourceVersion: params.sourceVersion,
        confidence: step.confidence,
        message: isPredicted
          ? tai(
              'ai.tools.ltp.reminderPredicted',
              '复核排期：{{title}}（推测窗口 {{date}}，以本服公告为准）',
              { title: step.title, date: step.windowStart.slice(0, 10) },
            )
          : tai('ai.tools.ltp.reminderConfirmed', '目标窗口开放：{{title}}（本服已确认）', {
              title: step.title,
            }),
        status: 'scheduled',
      });
    }
    return reminders;
  }
}
