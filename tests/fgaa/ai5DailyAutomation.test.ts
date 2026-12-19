import test from 'node:test';
import assert from 'node:assert/strict';
import { ArtifactStore } from '../../src/fgaa/ai/artifactStore';
import {
  DailyAutomationManager,
  registerDailyAutomationTools,
} from '../../src/fgaa/ai/dailyAutomationManager';
import { HostToolRegistry } from '../../src/fgaa/ai/toolRegistry';
import type { ProfileScope } from '../../src/fgaa/ai/types';

test('AI-5: approved batch authorization enforces scope/budgets, survives disconnect retries without resetting budget, stops on target, and reconciles drops without double-counting', async () => {
  const scope: ProfileScope = { profileId: 'acc_cn', region: 'CN' };
  const manager = new DailyAutomationManager();
  manager.registerRoute({
    questKey: 'CN/93000001/3',
    region: 'CN',
    questId: 93000001,
    phase: 3,
    name: '冬木 X-A',
    autoNavSupported: true,
    apCost: 40,
  });
  manager.registerRoute({
    questKey: 'CN/94099999/3',
    region: 'CN',
    questId: 94099999,
    phase: 3,
    name: '未适配活动本',
    autoNavSupported: false,
    apCost: 40,
  });

  // Unverified route cannot be approved
  assert.throws(
    () =>
      manager.approveBatch({
        scope,
        windowStart: '2026-12-20T00:00:00Z',
        windowEnd: '2026-12-20T12:00:00Z',
        allowedQuestKeys: ['CN/94099999/3'],
        allowedDraftIds: ['draft_1'],
        maxRuns: 5,
        maxAp: 200,
        maxApples: 0,
      }),
    /ROUTE_NOT_APPROVED_FOR_AUTOMATION/,
  );

  const auth = manager.approveBatch({
    scope,
    windowStart: '2026-12-20T00:00:00Z',
    windowEnd: '2026-12-20T12:00:00Z',
    allowedQuestKeys: ['CN/93000001/3'],
    allowedDraftIds: ['draft_1'],
    maxRuns: 5,
    maxAp: 200,
    maxApples: 1,
    targetItemId: '6505',
    targetItemCount: 3,
  });
  assert.equal(auth.allowSq, false);
  assert.equal(auth.includesAiRecoveryPermission, false);

  // Unapproved quest or unapproved team is strictly blocked
  const badQuest = manager.canDispatchNextRun({
    authId: auth.authId,
    scope,
    questKey: 'CN/93031301/3',
    draftId: 'draft_1',
    nowIso: '2026-12-20T02:00:00Z',
  });
  assert.equal(badQuest.allowed, false);
  assert.equal(badQuest.action, 'pause_needs_new_auth');

  const badTeam = manager.canDispatchNextRun({
    authId: auth.authId,
    scope,
    questKey: 'CN/93000001/3',
    draftId: 'draft_other',
    nowIso: '2026-12-20T02:00:00Z',
  });
  assert.equal(badTeam.allowed, false);

  // Run 1 settles with 2 bones and 1 apple; duplicate settlement for same battleInstanceId is ignored
  assert.equal(
    manager.recordSettlement({
      battleInstanceId: 'battle_001',
      authId: auth.authId,
      profileId: scope.profileId,
      region: scope.region,
      questKey: 'CN/93000001/3',
      draftId: 'draft_1',
      settledAt: '2026-12-20T02:05:00Z',
      durationMs: 70_000,
      apSpent: 40,
      applesUsed: 1,
      sqUsed: 0,
      drops: { '6505': 2 },
      supportMisses: 0,
      stopReason: 'completed',
    }),
    true,
  );
  assert.equal(
    manager.recordSettlement({
      battleInstanceId: 'battle_001',
      authId: auth.authId,
      profileId: scope.profileId,
      region: scope.region,
      questKey: 'CN/93000001/3',
      draftId: 'draft_1',
      settledAt: '2026-12-20T02:05:01Z',
      durationMs: 70_000,
      apSpent: 40,
      applesUsed: 1,
      sqUsed: 0,
      drops: { '6505': 2 },
      supportMisses: 0,
      stopReason: 'completed',
    }),
    false,
    'duplicate battle settlement must be ignored',
  );

  // Disconnect retry must NOT reset apple or AP budget
  manager.recordDisconnectRetry(auth.authId);
  const needSecondApple = manager.canDispatchNextRun({
    authId: auth.authId,
    scope,
    questKey: 'CN/93000001/3',
    draftId: 'draft_1',
    nowIso: '2026-12-20T02:10:00Z',
    nextRunNeedsApple: true,
  });
  assert.equal(needSecondApple.allowed, false);
  assert.equal(needSecondApple.action, 'stop_budget_exhausted');
  assert.equal(needSecondApple.remainingApples, 0);

  // SQ consumption is rejected by default
  const needSq = manager.canDispatchNextRun({
    authId: auth.authId,
    scope,
    questKey: 'CN/93000001/3',
    draftId: 'draft_1',
    nowIso: '2026-12-20T02:10:00Z',
    nextRunNeedsSq: true,
  });
  assert.equal(needSq.allowed, false);

  // Run 2 settles with 1 more bone -> total 3/3 -> immediately stops (stop_target_reached)
  manager.recordSettlement({
    battleInstanceId: 'battle_002',
    authId: auth.authId,
    profileId: scope.profileId,
    region: scope.region,
    questKey: 'CN/93000001/3',
    draftId: 'draft_1',
    settledAt: '2026-12-20T02:15:00Z',
    durationMs: 80_000,
    apSpent: 40,
    applesUsed: 0,
    sqUsed: 0,
    drops: { '6505': 1 },
    supportMisses: 1,
    stopReason: 'target_reached',
  });
  const afterTarget = manager.canDispatchNextRun({
    authId: auth.authId,
    scope,
    questKey: 'CN/93000001/3',
    draftId: 'draft_1',
    nowIso: '2026-12-20T02:16:00Z',
  });
  assert.equal(afterTarget.allowed, false);
  assert.equal(afterTarget.action, 'stop_target_reached');

  // Reconcile drops against snapshot timestamp (only battle_002 occurred after 02:10)
  const registry = new HostToolRegistry();
  const artifacts = new ArtifactStore();
  registerDailyAutomationTools(registry, manager);
  const review = await registry.invoke(
    'runs.review',
    {
      questKey: 'CN/93000001/3',
      snapshotScannedAt: '2026-12-20T02:10:00Z',
      targetItemId: '6505',
      remainingDeficit: 6,
      dailyApBudget: 288,
    },
    {
      scope,
      sessionScope: 'chat',
      artifacts,
      allowedTools: new Set(['runs.review', 'task.preview', 'route.capabilities']),
    },
  );
  assert.equal(review.status, 'ok');
  const data = review.data as {
    totalRuns: number;
    reconciledAfterSnapshotRuns: number;
    observedDropRatePerRun: number;
    estimatedRemainingRuns: number;
  };
  assert.equal(data.totalRuns, 2);
  assert.equal(data.reconciledAfterSnapshotRuns, 1);
  assert.equal(data.observedDropRatePerRun, 1.5);
  assert.equal(data.estimatedRemainingRuns, 4); // 6 / 1.5 = 4 runs
});
