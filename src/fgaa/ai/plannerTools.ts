import type { SchedulePolicy } from '@/types/interface';
import type { AccountSnapshotStore } from './accountSnapshot';
import {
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
    scheduleAdapter?: SchedulePolicyAdapter;
    chaldeaProvider?: ChaldeaDataProvider;
  },
): void {
  const nowIso = () => deps.dataset.nowIso?.() ?? new Date().toISOString();
  const scheduleAdapter = deps.scheduleAdapter ?? createInMemoryScheduleAdapter();

  registry.register({
    name: 'calendar.search',
    label: tai('ai.tools.plan.calendarLabel', '检索区服活动档期'),
    description: 'Search current and future events for the bound region with explicit confidence labels.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        itemId: { type: 'string' },
        onlyToday: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const nowMs = Date.parse(nowIso());
      const events = deps.dataset.events.filter((e) => {
        if (e.region !== ctx.scope.region) return false;
        if (e.endAt && Date.parse(e.endAt) < nowMs) return false;
        if (params.onlyToday && e.startAt && Date.parse(e.startAt) > nowMs) return false;
        if (params.itemId) {
          const id = String(params.itemId);
          return (
            e.shopItems.some((s) => s.itemId === id) ||
            e.farmingQuests.some((q) => (q.dropsPerRun[id] ?? 0) > 0)
          );
        }
        return true;
      });
      return {
        status: 'ok',
        summary: tai('ai.tools.plan.calendarSummary', '检索到 {{count}} 项区服 {{region}} 档期记录', {
          count: events.length,
          region: ctx.scope.region,
        }),
        data: { dataVersion: deps.dataset.dataVersion, events },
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
    execute: (params, ctx): StructuredToolOutput => {
      const hits = deps.dataset.events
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
    description: 'Inspect quest AP cost, drop samples, repeatability, and auto-navigation status.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: { questId: { type: 'number' } },
      required: ['questId'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const qid = Number(params.questId);
      const allQuests = [
        ...deps.dataset.permanentQuests,
        ...deps.dataset.events.flatMap((e) => e.farmingQuests),
      ];
      const q = allQuests.find((x) => x.questId === qid);
      if (!q) {
        return {
          status: 'failed',
          summary: tai('ai.tools.plan.questNotFound', '未找到关卡 {{questId}}', { questId: qid }),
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
        data: q,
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
        servantName: { type: 'string' },
        servantId: { type: 'number' },
        rarity: { type: 'number' },
        currentAscension: { type: 'number' },
        targetAscension: { type: 'number' },
        currentSkills: { type: 'array', items: { type: 'number' } },
        targetSkills: { type: 'array', items: { type: 'number' } },
        currentAppendSkills: { type: 'array', items: { type: 'number' } },
        targetAppendSkills: { type: 'array', items: { type: 'number' } },
        targets: { type: 'array', items: { type: 'object' } },
      },
      required: ['servantName'],
      additionalProperties: false,
    },
    execute: async (params, ctx): Promise<StructuredToolOutput> => {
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

        const table = servantId > 0 ? deps.dataset.servantGrowthTables?.[servantId] : undefined;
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
      properties: { eventId: { type: 'string' }, deficits: { type: 'object' } },
      required: ['eventId'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const ev = deps.dataset.events.find(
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
      properties: { itemId: { type: 'string' } },
      required: ['itemId'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const id = String(params.itemId);
      const permanent = deps.dataset.permanentQuests.filter((q) => (q.dropsPerRun[id] ?? 0) > 0);
      const events = deps.dataset.events.filter(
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

  const farmCompareHandler = (
    params: Record<string, unknown>,
    ctx: { scope: { profileId: string; region: string } },
  ): StructuredToolOutput => {
    const demands = (params.demands as Array<{ itemId: string; name: string; deficit: number }>) ?? [];
    const comparison = compareFarmingRoutes({
      demands,
      permanentQuests: deps.dataset.permanentQuests,
      events: deps.dataset.events.filter((e) => e.region === ctx.scope.region),
      nowIso: nowIso(),
      deadlineIso: params.deadlineIso ? String(params.deadlineIso) : null,
      onlyToday: Boolean(params.onlyToday),
      dailyApBudget: params.dailyApBudget ? Number(params.dailyApBudget) : 288,
    });
    return {
      status: 'ok',
      summary: tai('ai.tools.plan.farmCompareSummary', '已比较 {{count}} 条刷取路线', {
        count: comparison.options.length,
      }),
      data: comparison,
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
        demands: { type: 'array', items: { type: 'object' } },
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
    description: 'Compare farm_now vs wait_event vs hybrid strategies with AP savings and deadline risks.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        demands: { type: 'array', items: { type: 'object' } },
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
        steps: { type: 'array', items: { type: 'object' } },
        reservedAllocations: { type: 'object' },
        deadline: { type: 'string' },
      },
      required: ['title', 'goals', 'steps'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const snap = deps.snapshotStore.getOrCreate(ctx.scope);
      const draft = deps.planStore.createDraft({
        scope: ctx.scope,
        title: String(params.title),
        goals: (params.goals as string[]) ?? [],
        deadline: params.deadline ? String(params.deadline) : null,
        snapshotVersion: snap.version,
        dataVersion: deps.dataset.dataVersion,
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
      const allDemands = plan.steps.flatMap((s) => s.demands);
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
