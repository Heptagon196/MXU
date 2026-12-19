import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountSnapshotStore } from '../../src/fgaa/ai/accountSnapshot';
import { ArtifactStore } from '../../src/fgaa/ai/artifactStore';
import {
  DEFAULT_BATTLE_DATASET,
  registerBattleGenerationAndTuningTools,
  type MatchedTeamEntry,
  type PublicTeamRecord,
} from '../../src/fgaa/ai/battleGenerationAndTuning';
import { HostToolRegistry } from '../../src/fgaa/ai/toolRegistry';
import {
  registerVerifyBattleTools,
  type AccountSnapshotData,
  type BattleDraftData,
  type QuestRefData,
} from '../../src/fgaa/ai/verifyBattleTools';
import type { ProfileScope } from '../../src/fgaa/ai/types';

test('AI-3: guide extraction (formation-only never fabricates turns), disambiguation, same-score distinct class board recalculation, public team matching & optimization', async () => {
  const scopeA: ProfileScope = { profileId: 'acc_a', region: 'CN' };
  const scopeB: ProfileScope = { profileId: 'acc_b', region: 'CN' };
  const snaps = new AccountSnapshotStore();
  const artifacts = new ArtifactStore();
  const registry = new HostToolRegistry();
  registerVerifyBattleTools(registry);

  const now = '2026-12-20T02:00:00Z';
  // Account A: has NP damage board node (+15%) and MLB 6-bonus CE; total board score = 1000
  snaps.mergePartialScan(scopeA, {
    scanBatchId: 'b1',
    observedAt: now,
    source: 'maa_scan',
    servants: [
      {
        instanceId: 'medusa_a',
        servantId: 105600,
        name: '美杜莎〔Saber〕',
        level: 90,
        npLevel: 2,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
      {
        instanceId: 'waver_a',
        servantId: 500300,
        name: '诸葛孔明',
        level: 90,
        npLevel: 1,
        skills: [10, 10, 10],
        appendSkills: [0, 0, 0, 0, 0],
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
    craftEssences: [
      {
        instanceId: 'ce_bg_1',
        ceId: 940010,
        name: '黑之圣杯',
        level: 100,
        mlb: true,
        count: 1,
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
    classBoards: [
      {
        boardKind: 'class',
        boardKey: 'saber',
        visibleTotalScore: 1000,
        coverage: 'confirmed',
        nodes: [
          { nodeId: 'saber_np_boost', effectType: 'np_damage', bonusPercent: 15, status: 'enhanced' },
          { nodeId: 'saber_star_gen', effectType: 'star_gen', bonusPercent: 15, status: 'locked' },
        ],
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
  });

  // Account B: IDENTICAL board score (1000) but different node enhanced (star_gen instead of np_damage) and lacks MLB CE!
  snaps.mergePartialScan(scopeB, {
    scanBatchId: 'b2',
    observedAt: now,
    source: 'maa_scan',
    servants: [
      {
        instanceId: 'medusa_b',
        servantId: 105600,
        name: '美杜莎〔Saber〕',
        level: 90,
        npLevel: 2,
        skills: [8, 8, 8],
        appendSkills: [0, 0, 0, 0, 0],
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
    craftEssences: [
      {
        instanceId: 'ce_bg_b',
        ceId: 940010,
        name: '黑之圣杯',
        level: 20,
        mlb: false,
        count: 1,
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
    classBoards: [
      {
        boardKind: 'class',
        boardKey: 'saber',
        visibleTotalScore: 1000,
        coverage: 'confirmed',
        nodes: [
          { nodeId: 'saber_np_boost', effectType: 'np_damage', bonusPercent: 15, status: 'locked' },
          { nodeId: 'saber_star_gen', effectType: 'star_gen', bonusPercent: 15, status: 'enhanced' },
        ],
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
  });

  const exactTeam: PublicTeamRecord = {
    teamId: 'team_exact_1',
    author: 'MasterX',
    source: 'chaldea_public',
    region: 'CN',
    questId: 9409901,
    phase: 3,
    enemyHash: 'hash_v1',
    title: '剑美杜莎 90++ 精确队',
    notes: '常规周回说明',
    likes: 128,
    bonusCeCount: 5,
    draft: {
      draftId: 'draft_exact_1',
      name: '剑美杜莎 90++',
      slots: [
        {
          position: 1,
          role: 'own',
          servantId: 105600,
          name: '美杜莎〔Saber〕',
          ceId: 940010,
          ceMlb: true,
          requireSkills: [8, 8, 8],
          requireNpLevel: 2,
        },
        {
          position: 2,
          role: 'support',
          servantId: 504500,
          name: '术呆',
          unknownSupportNodes: false,
        },
      ],
      requiredClassBoardNodes: [{ boardKey: 'saber', boardKind: 'class', nodeId: 'saber_np_boost' }],
      wavesPlan: [
        { wave: 1, attackerPosition: 1, baseNpDamageAtNp1: 95000, npGainPercent: 100, skillClicks: 3 },
      ],
      fgaExpressible: true,
      liveRecognizable: true,
    },
  };

  const similarTeamWithUnsupported: PublicTeamRecord = {
    teamId: 'team_similar_2',
    author: 'MasterY',
    source: 'chaldea_public',
    region: 'CN',
    questId: 9409902, // Different quest (similar template only)
    phase: 3,
    title: '相似关卡条件手牌队（模拟支持但原版FGA不支持）',
    notes: '需要条件看牌分支',
    likes: 64,
    bonusCeCount: 6,
    requiresConditionalCards: true,
    draft: {
      draftId: 'draft_sim_2',
      name: '条件手牌模板',
      slots: [
        { position: 1, role: 'own', servantId: 105600, name: '美杜莎〔Saber〕', ceId: 940010, ceMlb: false },
        { position: 2, role: 'support', unknownSupportNodes: true },
      ],
      wavesPlan: [
        {
          wave: 1,
          attackerPosition: 1,
          baseNpDamageAtNp1: 95000,
          npGainPercent: 100,
          skillClicks: 4,
          conditionalBranch: true,
        },
      ],
      fgaExpressible: false,
      liveRecognizable: true,
    },
  };

  registerBattleGenerationAndTuningTools(registry, {
    snapshotStore: snaps,
    dataset: {
      catalog: DEFAULT_BATTLE_DATASET.catalog,
      publicTeams: [exactTeam, similarTeamWithUnsupported],
    },
  });

  const allAllowed = new Set(registry.listNames());
  const ctxA = { scope: scopeA, sessionScope: 'chat' as const, artifacts, allowedTools: allAllowed };
  const ctxB = { scope: scopeB, sessionScope: 'chat' as const, artifacts, allowedTools: allAllowed };

  // 1. Ambiguous name "尼禄" must NOT guess between Nero and Nero Bride
  const ambig = await registry.invoke('catalog.resolve', { query: '尼禄' }, ctxA);
  assert.equal(ambig.status, 'incomplete');
  assert.equal((ambig.data as { ambiguous: boolean }).ambiguous, true);

  // 2. Formation-only image must NOT fabricate turns
  const extracted = await registry.invoke(
    'guide.extract',
    { sourceType: 'formation_image', detectedNames: ['剑美杜莎', '术呆', '黑杯'], hasTurnSteps: false },
    ctxA,
  );
  assert.equal(extracted.status, 'ok');
  assert.equal((extracted.data as { formationOnly: boolean; fabricatedTurns: boolean }).formationOnly, true);
  assert.equal((extracted.data as { fabricatedTurns: boolean }).fabricatedTurns, false);

  // 3. Same quest recalculated with Account A vs Account B (same board score 1000, different nodes & CE MLB)
  const questA = artifacts.put<QuestRefData>({
    type: 'QuestRef',
    scope: scopeA,
    summary: '活动 90++',
    source: 'fixture',
    data: {
      region: 'CN',
      questId: 9409901,
      phase: 3,
      enemyHash: 'hash_v1',
      name: '活动 90++',
      routeSupported: true,
      waves: [{ wave: 1, enemies: [{ name: 'Boss', hp: 125000, className: 'Lancer' }] }],
    },
  });
  const questB = artifacts.put<QuestRefData>({
    type: 'QuestRef',
    scope: scopeB,
    summary: '活动 90++',
    source: 'fixture',
    data: {
      region: 'CN',
      questId: 9409901,
      phase: 3,
      enemyHash: 'hash_v1',
      name: '活动 90++',
      routeSupported: true,
      waves: [{ wave: 1, enemies: [{ name: 'Boss', hp: 125000, className: 'Lancer' }] }],
    },
  });

  const matchA = await registry.invoke('teams.match', { questRef: questA.refId }, ctxA);
  const rowsA = (matchA.data as { matched: MatchedTeamEntry[] }).matched;
  const exactRowA = rowsA.find((r) => r.teamId === 'team_exact_1')!;
  const simRowA = rowsA.find((r) => r.teamId === 'team_similar_2')!;
  assert.equal(exactRowA.exactQuestMatch, true);
  assert.equal(exactRowA.bucket, 'reproducible', 'Account A with saber_np_boost + MLB Black Grail should pass');
  assert.equal(simRowA.isTemplateOnly, true, 'similar quest must be tagged as template only');
  assert.equal(simRowA.capabilityMatrix.fgaExpressible, false);
  assert.equal(simRowA.bucket, 'insufficient_data', 'unknown support board nodes should mark insufficient_data');

  const matchB = await registry.invoke('teams.match', { questRef: questB.refId }, ctxB);
  const rowsB = (matchB.data as { matched: MatchedTeamEntry[] }).matched;
  const exactRowB = rowsB.find((r) => r.teamId === 'team_exact_1')!;
  assert.equal(exactRowB.bucket, 'incompatible', 'Account B missing MLB CE must be rejected');

  // 4. Substitute finder suggests owned Waver (50% charger) for missing Castoria
  const subRes = await registry.invoke(
    'teams.substitute',
    { missingServantId: 504500, minNpCharge: 50 },
    ctxA,
  );
  assert.equal(subRes.status, 'ok');
  assert((subRes.data as { substitutes: Array<{ servantId: number }> }).substitutes.some((s) => s.servantId === 500300));

  // 5. Battle draft creation & localized patch do not mutate live task; battle.optimize proves skill-click reduction
  const draftCreated = await registry.invoke('battle.draft', { draft: exactTeam.draft }, ctxA);
  assert.equal((draftCreated.data as { modifiedLiveTask: boolean }).modifiedLiveTask, false);

  const snapArtifactA = artifacts.put<AccountSnapshotData>({
    type: 'AccountSnapshot',
    scope: scopeA,
    summary: 'Account A snapshot',
    source: 'fixture',
    data: {
      profileId: scopeA.profileId,
      region: scopeA.region,
      snapshotVersion: 1,
      servants: [
        { instanceId: 'medusa_a', servantId: 105600, name: '美杜莎〔Saber〕', level: 90, npLevel: 2, skills: [10, 10, 10] },
      ],
      craftEssences: [{ ceId: 940010, name: '黑之圣杯', mlb: true, count: 1 }],
      classBoardSquares: {
        saber: [{ nodeId: 'saber_np_boost', effectType: 'np_damage', bonusPercent: 15, status: 'enhanced' }],
      },
      grandClassBoardSquares: {},
    },
  });

  // Optimize against a 110,000 HP wave where removing 1 skill click (-10% dmg) still clears >= 110,000
  const easyQuest = artifacts.put<QuestRefData>({
    type: 'QuestRef',
    scope: scopeA,
    summary: '可优化测试本',
    source: 'fixture',
    data: {
      region: 'CN',
      questId: 9409901,
      phase: 3,
      name: '可优化测试本',
      waves: [{ wave: 1, enemies: [{ name: 'Boss', hp: 110000, className: 'Lancer' }] }],
    },
  });
  const optRes = await registry.invoke(
    'battle.optimize',
    { questRef: easyQuest.refId, draftRef: draftCreated.artifactRef, snapshotRef: snapArtifactA.refId },
    ctxA,
  );
  assert.equal(optRes.status, 'ok');
  const best = (optRes.data as { bestCandidate: { savedClicks: number; passed: boolean } | null }).bestCandidate;
  assert(best && best.passed && best.savedClicks === 1, 'optimizer should prove 1 saved skill click still passes');

  // 6. Breakpoint analysis on tight HP (135,000) recommends enhancing missing board node
  const snapNoBoard = artifacts.put<AccountSnapshotData>({
    type: 'AccountSnapshot',
    scope: scopeA,
    summary: '未点星图快照',
    source: 'fixture',
    data: {
      profileId: scopeA.profileId,
      region: scopeA.region,
      snapshotVersion: 1,
      servants: [
        { instanceId: 'medusa_a', servantId: 105600, name: '美杜莎〔Saber〕', level: 90, npLevel: 2, skills: [9, 9, 9] },
      ],
      craftEssences: [{ ceId: 940010, name: '黑之圣杯', mlb: true, count: 1 }],
      classBoardSquares: {
        saber: [{ nodeId: 'saber_np_boost', effectType: 'np_damage', bonusPercent: 15, status: 'locked' }],
      },
      grandClassBoardSquares: {},
    },
  });
  const bpRes = await registry.invoke(
    'growth.breakpoint',
    { questRef: questA.refId, draftRef: draftCreated.artifactRef, snapshotRef: snapNoBoard.refId },
    ctxA,
  );
  assert.equal(bpRes.status, 'ok');
  assert((bpRes.data as { recommended: { upgrade: string } | null }).recommended?.upgrade.includes('星图'));
});
