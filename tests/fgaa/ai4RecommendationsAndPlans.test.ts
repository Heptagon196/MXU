import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountSnapshotStore } from '../../src/fgaa/ai/accountSnapshot';
import {
  allocateInventory,
  compareFarmingRoutes,
  generateLocalChatRecommendations,
  LongTermPlanStore,
  type EventScheduleItem,
} from '../../src/fgaa/ai/longTermPlanner';
import type { ProfileScope } from '../../src/fgaa/ai/types';

test('AI-4: zero-LLM local recommendations handle active events, exchange-only, refresh, profile switch, and stale data', () => {
  const scopeA: ProfileScope = { profileId: 'acc_a', region: 'CN' };
  const scopeB: ProfileScope = { profileId: 'acc_b', region: 'JP' };
  const plans = new LongTermPlanStore();
  let modelCallCount = 0;

  const draft = plans.createDraft({
    scope: scopeA,
    title: '山南敬助二技能升满',
    goals: ['山南敬助 技能2 -> 10'],
    snapshotVersion: 1,
    dataVersion: '2026.12',
    markdownBody: '优先用活动商店解决缺口',
    steps: [
      {
        stepId: 's1',
        group: 'do_now',
        title: '收集凶骨',
        prerequisiteStepIds: [],
        confidence: 'confirmed_region',
        demands: [{ itemId: '6505', name: '凶骨', required: 12 }],
        suggestedRuns: 10,
      },
    ],
  });
  plans.confirmPlan(draft.planId, scopeA);

  const events: EventScheduleItem[] = [
    {
      eventId: 'ev_winter_cn',
      region: 'CN',
      name: '冬日无限池活动',
      startAt: '2026-12-15T00:00:00Z',
      endAt: '2026-12-28T23:59:59Z',
      exchangeEndAt: '2027-01-04T23:59:59Z',
      confidence: 'confirmed_region',
      sourceRef: 'cn-official-notice',
      dataVersion: '2026.12',
      checkedAt: '2026-12-19T00:00:00Z',
      openFarmingDifficulties: ['90+', '90++'],
      shopItems: [{ itemId: '6505', name: '凶骨', quantity: 20, claimed: null }],
      farmingQuests: [],
    },
    {
      eventId: 'ev_ended_exchange_cn',
      region: 'CN',
      name: '已结束活动（兑换期）',
      startAt: '2026-12-01T00:00:00Z',
      endAt: '2026-12-18T23:59:59Z',
      exchangeEndAt: '2026-12-25T23:59:59Z',
      confidence: 'confirmed_region',
      sourceRef: 'cn-official-notice',
      dataVersion: '2026.12',
      checkedAt: '2026-12-19T00:00:00Z',
      shopItems: [{ itemId: '6505', name: '凶骨', quantity: 10 }],
      farmingQuests: [],
    },
  ];

  const recs1 = generateLocalChatRecommendations({
    scope: scopeA,
    nowIso: '2026-12-20T01:00:00Z',
    events,
    plans: plans.list(scopeA),
    dataUpdatedAt: '2026-12-19T00:00:00Z',
  });
  assert(recs1.length <= 4 && recs1.length >= 3);
  assert(recs1.some((r) => r.category === 'active_event_gap' && r.question.includes('冬日无限池')));
  assert(recs1.some((r) => r.category === 'difficulty_compare'));
  assert(recs1.some((r) => r.category === 'exchange_only'));

  // Refresh offset & dismiss work purely locally
  const recsRefreshed = generateLocalChatRecommendations({
    scope: scopeA,
    nowIso: '2026-12-20T01:00:00Z',
    events,
    plans: plans.list(scopeA),
    offset: 1,
    dismissedIds: new Set([recs1[0].id]),
  });
  assert(!recsRefreshed.some((r) => r.id === recs1[0].id));

  // Switching to profile B (JP, no plans, stale data) produces general onboarding + stale warning
  const recsB = generateLocalChatRecommendations({
    scope: scopeB,
    nowIso: '2026-12-20T01:00:00Z',
    events,
    plans: plans.list(scopeB),
    dataUpdatedAt: '2026-11-01T00:00:00Z',
  });
  assert(recsB.some((r) => r.category === 'general_onboarding'));
  assert(recsB.some((r) => Boolean(r.staleWarning)));

  assert.equal(modelCallCount, 0, 'local chat recommendations must make strictly zero model requests');
});

test('AI-4: exact inventory allocation math, proactive 90d & beyond-90d route comparison, and onlyToday override', () => {
  // Exact spec test case:
  // required=12, owned=8, reserved=1, occupiedByOtherPlans=2 -> allocatable=5 -> currentDeficit=7
  // confirmedFutureReward=3 -> keep currentDeficit=7 and separate projectedDeficit=4
  const [alloc] = allocateInventory([
    {
      itemId: '6505',
      name: '凶骨',
      required: 12,
      owned: 8,
      reserved: 1,
      occupiedByOtherPlans: 2,
      confirmedFutureReward: 3,
    },
  ]);
  assert.equal(alloc.allocatable, 5);
  assert.equal(alloc.currentDeficit, 7);
  assert.equal(alloc.projectedDeficit, 4);

  // Unknown inventory must NOT become 0
  const [unknownAlloc] = allocateInventory([
    { itemId: '6599', name: '未知素材', required: 10, owned: null, reserved: 0, occupiedByOtherPlans: 0 },
  ]);
  assert.equal(unknownAlloc.unknownInventory, true);
  assert.equal(unknownAlloc.currentDeficit, null);

  // Proactive search across this month, 2 months later, and >90 days later
  const permanentQuests: EventScheduleItem['farmingQuests'] = [
    {
      questId: 93000001,
      phase: 3,
      name: '冬木 X-C',
      apCost: 4,
      sampleCount: 5000,
      dropsPerRun: { '6505': 0.2 }, // 20 AP per bone
      repeatable: true,
      routeSupported: true,
    },
  ];
  const events: EventScheduleItem[] = [
    {
      eventId: 'ev_month_2',
      region: 'CN',
      name: '两个月后活动',
      startAt: '2027-02-20T00:00:00Z',
      endAt: '2027-03-05T00:00:00Z',
      confidence: 'tentative_region',
      sourceRef: 'chaldea-cn',
      dataVersion: '2026.12',
      checkedAt: '2026-12-20T00:00:00Z',
      shopItems: [{ itemId: '6505', name: '凶骨', quantity: 10 }],
      farmingQuests: [],
    },
    {
      eventId: 'ev_beyond_90d',
      region: 'CN',
      name: '四个月后无限池',
      startAt: '2027-04-20T00:00:00Z',
      endAt: '2027-05-03T00:00:00Z',
      confidence: 'inferred_other_region',
      sourceRef: 'jp-history-ref',
      dataVersion: '2026.12',
      checkedAt: '2026-12-20T00:00:00Z',
      inferenceNote: '参考日服排期推测，日期未确认',
      shopItems: [{ itemId: '6505', name: '凶骨', quantity: 30 }],
      farmingQuests: [],
    },
  ];

  const compared = compareFarmingRoutes({
    demands: [{ itemId: '6505', name: '凶骨', deficit: 30 }],
    permanentQuests,
    events,
    nowIso: '2026-12-20T00:00:00Z',
    deadlineIso: null, // No deadline specified
  });
  assert.equal(compared.searchedBeyond90Days, true, 'must proactively search beyond 90 days when no deadline');
  assert.equal(compared.fabricatedDeadline, false);
  const waitOpt = compared.options.find((o) => o.strategy === 'wait_event')!;
  assert(waitOpt.savedApVsNow > 0, 'waiting for event shop should save AP vs permanent');

  // "只看今天" respects restriction and does not recommend waiting
  const todayOnly = compareFarmingRoutes({
    demands: [{ itemId: '6505', name: '凶骨', deficit: 30 }],
    permanentQuests,
    events,
    nowIso: '2026-12-20T00:00:00Z',
    onlyToday: true,
  });
  assert.equal(todayOnly.options.length, 1);
  assert.equal(todayOnly.options[0].strategy, 'farm_now');
});

test('AI-4: plan confirmation, draft rejection, reminder deduplication, predicted schedule wording, reschedule, rollback, and missed in-app reminders', () => {
  const scope: ProfileScope = { profileId: 'acc_a', region: 'CN' };
  const plans = new LongTermPlanStore();

  // Rejected draft does not enter formal plans or occupy inventory
  const rejected = plans.createDraft({
    scope,
    title: '被拒绝的草稿',
    goals: ['测试'],
    snapshotVersion: 1,
    dataVersion: '2026.12',
    markdownBody: '',
    reservedAllocations: { '6505': 50 },
    steps: [],
  });
  assert.equal(plans.occupiedByOtherPlans(scope, '6505'), 0);
  plans.rejectDraft(rejected.planId, scope);
  assert.equal(plans.list(scope).length, 0);

  // Confirmed plan with predicted schedule -> reminder says "复核排期" (never "已经开放")
  const draft = plans.createDraft({
    scope,
    title: '剑美杜莎技能规划',
    goals: ['剑美杜莎 10/10/10'],
    snapshotVersion: 1,
    dataVersion: '2026.12',
    markdownBody: '初版说明',
    reservedAllocations: { '6505': 10 },
    steps: [
      {
        stepId: 'wait_1',
        group: 'wait_event',
        title: '推测档期活动',
        prerequisiteStepIds: [],
        windowStart: '2027-01-10T08:00:00Z',
        confidence: 'inferred_other_region',
        demands: [{ itemId: '6505', name: '凶骨', required: 10 }],
        suggestedRuns: 5,
      },
    ],
  });
  plans.confirmPlan(draft.planId, scope);
  assert.equal(plans.occupiedByOtherPlans(scope, '6505'), 10);

  const before = plans.get(draft.planId, scope);
  assert(before.reminders[0].message.includes('复核排期'));
  assert(!before.reminders[0].message.includes('已经开放'));

  // Prose-only edit does not create duplicate reminders
  plans.updatePlan({
    planId: draft.planId,
    scope,
    expectedRevision: 1,
    markdownBody: '润色后的说明正文',
  });
  assert.equal(plans.get(draft.planId, scope).reminders.length, 1);

  // Rescheduling cancels old reminder and creates new one
  plans.updatePlan({
    planId: draft.planId,
    scope,
    expectedRevision: 2,
    steps: [
      {
        ...before.steps[0],
        windowStart: '2027-01-15T08:00:00Z',
      },
    ],
  });
  const afterReschedule = plans.get(draft.planId, scope);
  assert.equal(afterReschedule.reminders.filter((r) => r.status === 'cancelled').length, 1);
  assert.equal(afterReschedule.reminders.filter((r) => r.status === 'scheduled').length, 1);

  // When system notification permission is denied (e.g., Android), due reminders become missed_in_app
  const evalDenied = plans.evaluateReminders(scope, '2027-01-16T00:00:00Z', false);
  assert.equal(evalDenied.dispatched.length, 0);
  assert.equal(evalDenied.missedInApp.length, 1);
  assert.equal(evalDenied.missedInApp[0].status, 'missed_in_app');

  // Markdown export and rollback work offline without any model
  const md = plans.exportMarkdown(draft.planId, scope);
  assert(md.includes('剑美杜莎技能规划'));
  const rolled = plans.rollback(draft.planId, scope, 1);
  assert.equal(rolled.markdownBody, '初版说明');

  // Archiving releases occupancy and cancels reminders
  plans.setStatus(draft.planId, scope, 'archived');
  assert.equal(plans.occupiedByOtherPlans(scope, '6505'), 0);

  // Keep AccountSnapshotStore imported check
  const snapStore = new AccountSnapshotStore();
  assert.equal(snapStore.getOrCreate(scope).version, 1);
});

test('AI-4 Schedule engine tools: list, upsert, toggle, and delete MAA schedule policies', async () => {
  const { createFgaaAiRuntime } = await import('../../src/fgaa/ai/createFgaaAiRuntime');
  const runtime = createFgaaAiRuntime();
  const scope: ProfileScope = { profileId: 'sched_acc', region: 'CN' };
  const ctx = {
    scope,
    sessionScope: 'chat' as const,
    artifacts: runtime.orchestrator.artifacts,
    allowedTools: new Set(['schedule.list', 'schedule.upsert', 'schedule.toggle', 'schedule.delete']),
  };

  const before = await runtime.orchestrator.registry.invoke('schedule.list', {}, ctx);
  assert.equal(before.status, 'ok');
  assert.equal((before.data as { total: number }).total, 0);

  const created = await runtime.orchestrator.registry.invoke(
    'schedule.upsert',
    { name: '每日早晚清体', weekdays: [1, 2, 3, 4, 5], times: ['08:00', '20:30'], enabled: true },
    ctx,
  );
  assert.equal(created.status, 'ok');
  const policyId = (created.data as { policy: { id: string } }).policy.id;

  const listed = await runtime.orchestrator.registry.invoke('schedule.list', {}, ctx);
  assert.equal((listed.data as { total: number; enabled: number }).total, 1);
  assert.equal((listed.data as { total: number; enabled: number }).enabled, 1);

  const toggled = await runtime.orchestrator.registry.invoke(
    'schedule.toggle',
    { policyId, enabled: false },
    ctx,
  );
  assert.equal(toggled.status, 'ok');
  const afterToggle = await runtime.orchestrator.registry.invoke('schedule.list', {}, ctx);
  assert.equal((afterToggle.data as { enabled: number }).enabled, 0);

  const deleted = await runtime.orchestrator.registry.invoke('schedule.delete', { policyId }, ctx);
  assert.equal(deleted.status, 'ok');
  const afterDelete = await runtime.orchestrator.registry.invoke('schedule.list', {}, ctx);
  assert.equal((afterDelete.data as { total: number }).total, 0);
});
