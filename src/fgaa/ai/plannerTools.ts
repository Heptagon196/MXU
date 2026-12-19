import type { AccountSnapshotStore } from './accountSnapshot';
import {
  allocateInventory,
  compareFarmingRoutes,
  type EventScheduleItem,
  type LongTermPlanStore,
  type PlanStep,
} from './longTermPlanner';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';

export interface PlannerDataset {
  events: EventScheduleItem[];
  permanentQuests: EventScheduleItem['farmingQuests'];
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
  },
): void {
  const nowIso = () => deps.dataset.nowIso?.() ?? new Date().toISOString();

  registry.register({
    name: 'calendar.search',
    label: '检索区服活动档期',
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
        summary: `检索到 ${events.length} 项区服 ${ctx.scope.region} 档期记录`,
        data: { dataVersion: deps.dataset.dataVersion, events },
      };
    },
  });

  registry.register({
    name: 'sources.search',
    label: '检索公开活动与公告出处',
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
        summary: `已核对 ${hits.length} 条档期来源`,
        data: { sources: hits },
        untrustedExternalData: true,
      };
    },
  });

  registry.register({
    name: 'quest.inspect',
    label: '查看关卡掉落与开放详情',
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
      if (!q) return { status: 'failed', summary: `未找到关卡 ${qid}` };
      return {
        status: 'ok',
        summary: `${q.name} (${q.apCost} AP, 样本 ${q.sampleCount}, 自动导航=${q.routeSupported ? '已覆盖' : '需手动'})`,
        data: q,
      };
    },
  });

  registry.register({
    name: 'growth.cost',
    label: '展开从者养成消耗',
    description: 'Expand ascension/skill/append growth costs per stage without adding unrequested Grail/Append steps.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        servantName: { type: 'string' },
        targets: { type: 'array', items: { type: 'object' } },
      },
      required: ['servantName', 'targets'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const targets = (params.targets as Array<{ itemId: string; name: string; required: number }>) ?? [];
      const merged = new Map<string, { itemId: string; name: string; required: number }>();
      for (const t of targets) {
        const prev = merged.get(t.itemId);
        merged.set(t.itemId, {
          itemId: t.itemId,
          name: t.name,
          required: (prev?.required ?? 0) + t.required,
        });
      }
      return {
        status: 'ok',
        summary: `${params.servantName} 养成共涉及 ${merged.size} 种素材`,
        data: { items: [...merged.values()] },
      };
    },
  });

  registry.register({
    name: 'inventory.allocate',
    label: '按优先级分配库存与算缺口',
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
        summary: `完成 ${results.length} 项素材分配（未知库存 ${unknownCount} 项）`,
        data: { allocations: results },
      };
    },
  });

  registry.register({
    name: 'plans.conflicts',
    label: '检查跨计划资源与 AP 冲突',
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
        summary: conflicts.length > 0 ? `发现 ${conflicts.length} 项跨计划库存争抢` : '当前无跨计划资源冲突',
        data: { conflicts },
      };
    },
  });

  registry.register({
    name: 'events.exchange',
    label: '比较活动商店兑换优先级',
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
      if (!ev) return { status: 'failed', summary: `未找到活动 ${params.eventId}` };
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
        summary: `已排序 ${ev.name} 商店 ${ranked.length} 项兑换建议（仅建议，不自动兑换）`,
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
    label: '查询素材常驻与活动来源',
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
        summary: `找到 ${permanent.length} 个常驻本与 ${events.length} 个活动来源`,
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
      summary: `已比较 ${comparison.options.length} 条刷取路线`,
      data: comparison,
    };
  };

  registry.register({
    name: 'farm.optimize',
    label: '求解多素材联合最优刷取路线',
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
    label: '对照现在刷、等活动与混合路线',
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
    label: '列出当前档案长期计划',
    description: 'List long-term plans for current profile/region.',
    effect: 'local_read',
    allowedScopes: ['chat', 'mcp'],
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (_params, ctx): StructuredToolOutput => {
      const plans = deps.planStore.list(ctx.scope);
      return {
        status: 'ok',
        summary: `共有 ${plans.length} 份计划`,
        data: { plans },
      };
    },
  });

  registry.register({
    name: 'plans.read',
    label: '读取指定长期计划详情',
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
    label: '生成长期计划草稿',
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
        summary: `计划草稿：${draft.title}（待玩家确认）`,
        source: 'plans.draft',
        data: draft,
      });
      return {
        status: 'ok',
        summary: `已生成计划草稿 ${draft.planId}（尚未确认，不占用正式库存、不启用提醒）`,
        data: draft,
        artifactRef: ref.refId,
      };
    },
  });

  registry.register({
    name: 'reminders.preview',
    label: '预览计划本地提醒',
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
        summary: `计划「${plan.title}」共有 ${plan.reminders.length} 条待确认提醒`,
        data: { planId: plan.planId, status: plan.status, reminders: plan.reminders },
      };
    },
  });

  registry.register({
    name: 'plans.recalculate',
    label: '按最新快照重算计划缺口',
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
        summary: `已重算计划「${plan.title}」的 ${recalculated.length} 项素材缺口`,
        data: { planId: plan.planId, snapshotVersion: snap.version, recalculated },
      };
    },
  });
}
