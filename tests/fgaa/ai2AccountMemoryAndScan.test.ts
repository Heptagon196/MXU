import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountMemoryStore } from '../../src/fgaa/ai/accountMemory';
import { AccountSnapshotStore } from '../../src/fgaa/ai/accountSnapshot';
import { registerAccountAndMemoryTools } from '../../src/fgaa/ai/accountTools';
import { ArtifactStore } from '../../src/fgaa/ai/artifactStore';
import { HostToolRegistry } from '../../src/fgaa/ai/toolRegistry';
import type { ProfileScope } from '../../src/fgaa/ai/types';

test('AI-2: memory separation, hard limit conflict detection, pending confirmation, and delete purges index', () => {
  const store = new AccountMemoryStore();
  const scopeA: ProfileScope = { profileId: 'acc_a', region: 'CN' };
  const scopeB: ProfileScope = { profileId: 'acc_b', region: 'CN' };

  store.setUserMemory({
    scope: scopeA,
    category: 'hard_limit',
    key: 'no_sq_refill',
    value: 'true',
  });
  const pref = store.setUserMemory({
    scope: scopeA,
    category: 'long_term_preference',
    key: 'prefer_6_ce',
    value: 'yes',
  });
  // Model inference stays unconfirmed and excluded from active constraints
  const suggestion = store.proposeSuggestion({
    scope: scopeA,
    key: 'preferred_support',
    value: 'Castoria',
  });
  assert.equal(suggestion.confirmed, false);

  const resolved = store.resolveConstraints({
    scope: scopeA,
    goal: '今晚刷完 100 池',
    requestedOverrides: [{ key: 'no_sq_refill', value: 'false' }],
  });
  assert.equal(resolved.conflicts.length, 1, 'hard limit cannot be overridden silently');
  assert.equal(resolved.preferences.length, 1);
  assert.equal(resolved.hardLimits[0].key, 'no_sq_refill');

  // Profile B is isolated from Profile A
  assert.equal(store.list(scopeB).length, 0);

  // Confirming suggestion activates it
  store.confirmSuggestion(suggestion.id, scopeA, 'long_term_preference');
  assert.equal(store.list(scopeA).length, 3);

  // Deleting preference purges both search index and derived summary
  assert(store.search(scopeA, 'prefer_6_ce').length === 1);
  assert(store.getDerivedSummary(scopeA).includes('prefer_6_ce'));
  store.deleteMemory(pref.id, scopeA);
  assert.equal(store.search(scopeA, 'prefer_6_ce').length, 0);
  assert(!store.getDerivedSummary(scopeA).includes('prefer_6_ce'));
});

test('AI-2: account snapshot preserves duplicate copies, maxed-hidden servants, partial merges, distinct board nodes with identical score, manual corrections & accuracy stats', async () => {
  const snaps = new AccountSnapshotStore();
  const memories = new AccountMemoryStore();
  const scopeA: ProfileScope = { profileId: 'acc_a', region: 'CN' };
  const scopeB: ProfileScope = { profileId: 'acc_b', region: 'JP' };
  const now = '2026-12-20T01:30:00Z';

  // Seed detail scan with maxed Castoria #1 and non-maxed Castoria #2 (duplicate copies!)
  snaps.mergePartialScan(scopeA, {
    scanBatchId: 'batch_1',
    observedAt: now,
    source: 'maa_scan',
    servants: [
      {
        instanceId: 'castoria_copy_1',
        servantId: 504500,
        name: '阿尔托莉雅·卡斯特',
        level: 90,
        npLevel: 2,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        hiddenFromSkillList: true,
        meta: { source: 'maa_scan', scanBatchId: 'batch_1', observedAt: now, confidence: 0.97 },
      },
      {
        instanceId: 'castoria_copy_2',
        servantId: 504500,
        name: '阿尔托莉雅·卡斯特',
        level: 70,
        npLevel: 1,
        skills: [6, 6, 1],
        appendSkills: [0, 0, 0, 0, 0],
        meta: { source: 'maa_scan', scanBatchId: 'batch_1', observedAt: now, confidence: 0.96 },
      },
    ],
    inventory: [
      {
        itemId: '6505',
        name: '凶骨',
        category: 'material',
        quantity: 120,
        coverage: 'confirmed',
        meta: { source: 'maa_scan', scanBatchId: 'batch_1', observedAt: now, confidence: 0.99 },
      },
    ],
    // Same total score (1000) across two profiles with DIFFERENT actual nodes
    classBoards: [
      {
        boardKind: 'class',
        boardKey: 'saber',
        visibleTotalScore: 1000,
        coverage: 'confirmed',
        nodes: [
          { nodeId: 'saber_np_1', effectType: 'np_damage', bonusPercent: 10, status: 'enhanced' },
          { nodeId: 'saber_quick_1', effectType: 'card_quick', bonusPercent: 10, status: 'locked' },
        ],
        meta: { source: 'maa_scan', scanBatchId: 'batch_1', observedAt: now, confidence: 0.95 },
      },
    ],
  });

  // Profile B has identical visibleTotalScore=1000 but different enhanced node
  snaps.mergePartialScan(scopeB, {
    scanBatchId: 'batch_b1',
    observedAt: now,
    source: 'maa_scan',
    classBoards: [
      {
        boardKind: 'class',
        boardKey: 'saber',
        visibleTotalScore: 1000,
        coverage: 'confirmed',
        nodes: [
          { nodeId: 'saber_np_1', effectType: 'np_damage', bonusPercent: 10, status: 'locked' },
          { nodeId: 'saber_quick_1', effectType: 'card_quick', bonusPercent: 10, status: 'enhanced' },
        ],
        meta: { source: 'maa_scan', scanBatchId: 'batch_b1', observedAt: now, confidence: 0.95 },
      },
    ],
  });

  // Partial scan of Skill Enhancement list ONLY sees non-maxed copy #2; copy #1 must NOT be deleted!
  const afterPartial = snaps.mergePartialScan(scopeA, {
    scanBatchId: 'batch_2',
    observedAt: '2026-12-20T01:35:00Z',
    source: 'maa_scan',
    fromSkillEnhanceListOnly: true,
    servants: [
      {
        instanceId: 'castoria_copy_2',
        servantId: 504500,
        name: '阿尔托莉雅·卡斯特',
        level: 70,
        npLevel: null, // Skill list doesn't show NP level -> should preserve existing NP 1
        skills: [8, 6, 1],
        appendSkills: [null, null, null, null, null],
        meta: { source: 'maa_scan', scanBatchId: 'batch_2', observedAt: '2026-12-20T01:35:00Z', confidence: 0.96 },
      },
    ],
  });
  assert(afterPartial.servants.castoria_copy_1, 'maxed servant hidden from skill list must be preserved');
  assert.equal(afterPartial.servants.castoria_copy_1.npLevel, 2);
  assert.equal(afterPartial.servants.castoria_copy_2.npLevel, 1, 'partial scan preserves existing NP level');
  assert.deepEqual(afterPartial.servants.castoria_copy_2.skills, [8, 6, 1]);

  // Manual correction + conflicting scan enters reviewQueue rather than overwriting user edit
  snaps.applyManualCorrection({
    scope: scopeA,
    entityType: 'inventory',
    entityKey: '6505',
    patch: { quantity: 135, name: '凶骨' },
  });
  const afterConflict = snaps.mergePartialScan(scopeA, {
    scanBatchId: 'batch_3',
    observedAt: '2026-12-20T01:40:00Z',
    source: 'maa_scan',
    inventory: [
      {
        itemId: '6505',
        name: '凶骨',
        category: 'material',
        quantity: 12,
        coverage: 'confirmed',
        meta: { source: 'maa_scan', scanBatchId: 'batch_3', observedAt: '2026-12-20T01:40:00Z', confidence: 0.9 },
      },
    ],
  });
  assert.equal(afterConflict.inventory['6505'].quantity, 135, 'manual correction must not be silently overwritten');
  assert(
    afterConflict.reviewQueue.some((r) => r.entityKey === '6505' && r.reason === 'manual_correction_conflict'),
  );

  // Unclaimed scan stays staged until player claims it for a profile
  const staged = snaps.stageUnclaimedScan('adb:127.0.0.1:16384', {
    scanBatchId: 'unclaimed_1',
    observedAt: now,
    source: 'maa_scan',
    inventory: [
      {
        itemId: '6502',
        name: '英雄之证',
        category: 'material',
        quantity: 88,
        coverage: 'confirmed',
        meta: { source: 'maa_scan', scanBatchId: 'unclaimed_1', observedAt: now, confidence: 0.99 },
      },
    ],
  });
  assert.equal(snaps.listUnclaimedScans().length, 1);
  const claimed = snaps.claimScanBatch(staged.batchId, scopeA);
  assert.equal(claimed.inventory['6502'].quantity, 88);
  assert.equal(snaps.getOrCreate(scopeB).inventory['6502'], undefined);

  // Chaldea import diff preview does not mutate live snapshot
  const diff = snaps.previewChaldeaImport(scopeA, {
    items: { '6505': 200, '6510': 15 },
    servants: [{ instanceId: 'castoria_copy_1', svtId: 504500, level: 90, skills: [10, 10, 10] }],
    classBoardSquares: { saber: ['saber_np_1', 'saber_quick_1'] },
  });
  assert.equal(diff.inventoryChanges.length, 2);
  assert.equal(snaps.getOrCreate(scopeA).inventory['6505'].quantity, 135);

  // Per-field accuracy stats report correct / incorrect / unrecognized
  const stats = AccountSnapshotStore.computeFieldAccuracy([
    { field: 'skill2', observed: 10, expected: 10 },
    { field: 'skill2', observed: 8, expected: 9 },
    { field: 'skill2', observed: null, expected: 10 },
    { field: 'skill2', observed: '?', expected: 6 },
  ]);
  assert.deepEqual(stats, [{ field: 'skill2', correct: 1, incorrect: 1, unrecognized: 2 }]);

  // Tool registration check: boards.inspect & scan.propose
  const registry = new HostToolRegistry();
  const artifacts = new ArtifactStore();
  registerAccountAndMemoryTools(registry, { memoryStore: memories, snapshotStore: snaps });
  const ctxA = {
    scope: scopeA,
    sessionScope: 'chat' as const,
    artifacts,
    allowedTools: new Set(['boards.inspect', 'scan.propose', 'roster.search', 'account.coverage']),
  };
  const boardA = await registry.invoke('boards.inspect', { boardKind: 'class', boardKey: 'saber' }, ctxA);
  const boardB = await registry.invoke(
    'boards.inspect',
    { boardKind: 'class', boardKey: 'saber' },
    { ...ctxA, scope: scopeB },
  );
  assert.equal((boardA.data as { nodes: Array<{ status: string }> }).nodes[0].status, 'enhanced');
  assert.equal((boardB.data as { nodes: Array<{ status: string }> }).nodes[0].status, 'locked');

  const scanCard = await registry.invoke(
    'scan.propose',
    { missingFields: ['inventory:6599', 'board:grand:saber'] },
    ctxA,
  );
  assert.equal(scanCard.status, 'ok');
  assert.equal((scanCard.data as { autoStarted: boolean }).autoStarted, false);
});
