import test from 'node:test';
import assert from 'node:assert/strict';
import { createFgaaAiRuntime } from '../src/fgaa/ai/createFgaaAiRuntime';
import type { RunsReviewResult } from '../src/fgaa/ai/dailyAutomationManager';
import type { FarmCompareParetoAnalysis } from '../src/fgaa/ai/plannerTools';
import type { ProfileScope } from '../src/fgaa/ai/types';
import type { ExtendedSupportCriteria } from '../src/fgaa/partyEditorConfig';
import { InMemoryTelemetryAdapter } from '../src/fgaa/telemetry/telemetryBridge';
import { TelemetryStore } from '../src/fgaa/telemetry/telemetryStore';
import type {
  RunBreakdownRecord,
  SupportLiquiditySnapshotEvent,
  TelemetryDeviceClass,
} from '../src/fgaa/telemetry/types';

function makeRun(overrides: Partial<RunBreakdownRecord> & { runId: string }): RunBreakdownRecord {
  return {
    schemaVersion: 1,
    profileId: 'acc_cn_main',
    server: 'CN',
    deviceClass: 'windows_emu',
    questId: '94061636',
    planId: 'plan_lotto_a',
    planFingerprint: 'fp_a_v1',
    startedAt: Date.parse('2026-12-25T10:00:00Z'),
    outcome: 'completed',
    turnsActual: 3,
    turnsPlanned: 3,
    supportRefreshCount: 0,
    supportScrollCount: 1,
    phasesMs: {
      navigation: 0,
      supportSearch: 6_000,
      skillPhase: 24_000,
      attackAndNp: 52_000,
      followupExtra: 0,
      settlement: 18_000,
    },
    ...overrides,
  };
}

function makeSupportCriteria(overrides: Partial<ExtendedSupportCriteria> = {}): ExtendedSupportCriteria {
  return {
    memberType: 'player_support',
    servantId: 504500, // Castoria
    formId: null,
    minLevel: null,
    minNpLevel: null,
    minSkillLevels: [10, 10, 10],
    minAppendLevels: [null, null, null, null, null],
    maxAscended: null,
    classTab: 'class',
    alsoCheckAll: false,
    alsoCheckMix: false,
    classScore: null,
    grandScore: null,
    grandSupport: false,
    normalCeCandidates: [{ ceId: 940001, requireMlb: true }],
    bondCeEffect: 'any',
    extraCeCandidates: [],
    friendsOnly: null,
    friendNames: [],
    allowStoryNpcFallback: false,
    ...overrides,
  };
}

test('P4-3 AI runs.review: aggregates 6-phase stats per deviceClass, isolates contaminated runs, and identifies bottleneck', async () => {
  const scope: ProfileScope = { profileId: 'acc_cn_main', region: 'CN' };
  const store = new TelemetryStore(new InMemoryTelemetryAdapter());
  const baseTs = Date.parse('2026-12-25T12:00:00Z');

  // Seed 4 clean windows_emu runs (total = 100s each, attackAndNp = 52s bottleneck) + 1 contaminated paused run (+60s)
  for (let i = 0; i < 4; i += 1) {
    await store.recordRun(
      makeRun({
        runId: `win_clean_${i}`,
        deviceClass: 'windows_emu',
        startedAt: baseTs + i * 120_000,
        supportRefreshCount: i === 0 ? 2 : 0, // avg = 0.5
        turnsActual: i === 3 ? 4 : 3, // 3/4 = 0.75 actual 3T on clean completed
        outcome: i === 3 ? 'fallback_followup' : 'completed',
        phasesMs: {
          navigation: i === 0 ? 4_000 : 0,
          supportSearch: 8_000,
          skillPhase: 22_000,
          attackAndNp: 50_000,
          followupExtra: i === 3 ? 12_000 : 0,
          settlement: 18_000,
        },
        dropsObserved: { '6505': 2 },
      }),
    );
  }
  await store.recordRun(
    makeRun({
      runId: 'win_paused_1',
      deviceClass: 'windows_emu',
      startedAt: baseTs + 600_000,
      contaminated: true,
      outcome: 'completed',
      turnsActual: 3,
      phasesMs: {
        navigation: 0,
        supportSearch: 68_000, // 60s manual pause inflation
        skillPhase: 22_000,
        attackAndNp: 50_000,
        followupExtra: 0,
        settlement: 18_000,
      },
      dropsObserved: { '6505': 1 },
    }),
  );

  // Seed 2 clean android_local runs (slower device, supportSearch bottleneck = 45s)
  for (let i = 0; i < 2; i += 1) {
    await store.recordRun(
      makeRun({
        runId: `and_clean_${i}`,
        deviceClass: 'android_local',
        startedAt: baseTs + (i + 10) * 120_000,
        supportRefreshCount: 3,
        phasesMs: {
          navigation: 0,
          supportSearch: 45_000,
          skillPhase: 26_000,
          attackAndNp: 40_000,
          followupExtra: 0,
          settlement: 22_000,
        },
        dropsObserved: { '6505': 1 },
      }),
    );
  }

  const rt = createFgaaAiRuntime({ telemetryStore: store });
  const result = await rt.orchestrator.registry.invoke(
    'runs.review',
    {
      questKey: 'CN/94061636/1',
      snapshotScannedAt: new Date(baseTs + 300_000).toISOString(),
      targetItemId: '6505',
      remainingDeficit: 10,
    },
    {
      scope,
      sessionScope: 'chat',
      artifacts: rt.orchestrator.artifacts,
      allowedTools: new Set(['runs.review']),
    },
  );

  assert.equal(result.status, 'ok');
  const data = result.data as RunsReviewResult;
  assert.equal(data.dataSource, 'telemetry');
  assert.ok(data.telemetryBreakdown, 'telemetryBreakdown must be populated');
  assert.equal(data.telemetryBreakdown.totalRuns, 7);
  assert.equal(data.telemetryBreakdown.cleanRuns, 6);
  assert.equal(data.telemetryBreakdown.contaminatedCount, 1);
  assert.equal(data.telemetryBreakdown.byDeviceClass.length, 2);

  const win = data.telemetryBreakdown.byDeviceClass.find((d) => d.deviceClass === 'windows_emu')!;
  const android = data.telemetryBreakdown.byDeviceClass.find((d) => d.deviceClass === 'android_local')!;
  assert.ok(win && android);

  // Clean mean duration for windows_emu: (102+98+98+110)/4 = 102s = 102000ms (must NOT include 158s paused run!)
  assert.equal(win.sampleCount, 5);
  assert.equal(win.cleanSampleCount, 4);
  assert.equal(win.contaminatedCount, 1);
  assert.equal(win.meanPhasesMs.supportSearch, 8_000);
  assert.equal(win.meanPhasesMs.attackAndNp, 50_000);
  assert.equal(win.meanDurationMs, 102_000);
  assert.equal(win.topBottleneckPhase?.phase, 'attackAndNp');
  assert.equal(win.avgSupportRefreshes, 0.5);
  assert.equal(win.unattendedRate, 0.8); // 4 clean completed / 5 total
  assert.equal(win.actual3TRate, 0.8); // 4 of 5 completed finished in <= 3T

  // Android deviceClass stays strictly isolated with its own bottleneck
  assert.equal(android.cleanSampleCount, 2);
  assert.equal(android.meanDurationMs, 133_000);
  assert.equal(android.topBottleneckPhase?.phase, 'supportSearch');
  assert.equal(android.avgSupportRefreshes, 3);

  // Explicit deviceClass filter narrows result to android_local only
  const androidOnly = await rt.orchestrator.registry.invoke(
    'runs.review',
    {
      questKey: 'CN/94061636/1',
      deviceClass: 'android_local',
    },
    {
      scope,
      sessionScope: 'chat',
      artifacts: rt.orchestrator.artifacts,
      allowedTools: new Set(['runs.review']),
    },
  );
  const androidData = androidOnly.data as RunsReviewResult;
  assert.equal(androidData.telemetryBreakdown?.byDeviceClass.length, 1);
  assert.equal(androidData.telemetryBreakdown?.byDeviceClass[0].deviceClass, 'android_local');
  assert.equal(androidData.avgDurationMs, 133_000);
});

test('P4-3 AI runs.review: returns legacy_only gracefully when no telemetry exists', async () => {
  const scope: ProfileScope = { profileId: 'acc_legacy', region: 'CN' };
  const store = new TelemetryStore(new InMemoryTelemetryAdapter());
  const rt = createFgaaAiRuntime({ telemetryStore: store });

  rt.dailyManager.recordSettlement({
    battleInstanceId: 'legacy_001',
    profileId: scope.profileId,
    region: scope.region,
    questKey: 'CN/93000001/3',
    draftId: 'draft_1',
    settledAt: '2026-12-25T10:00:00Z',
    durationMs: 75_000,
    apSpent: 40,
    applesUsed: 0,
    sqUsed: 0,
    drops: { '6505': 2 },
    supportMisses: 0,
    stopReason: 'completed',
  });

  const res = await rt.orchestrator.registry.invoke(
    'runs.review',
    { questKey: 'CN/93000001/3', targetItemId: '6505' },
    {
      scope,
      sessionScope: 'chat',
      artifacts: rt.orchestrator.artifacts,
      allowedTools: new Set(['runs.review']),
    },
  );
  assert.equal(res.status, 'ok');
  const data = res.data as RunsReviewResult;
  assert.equal(data.dataSource, 'legacy_only');
  assert.equal(data.telemetryBreakdown, null);
  assert.equal(data.totalRuns, 1);
  assert.equal(data.avgDurationMs, 75_000);
  assert.equal(data.observedDropRatePerRun, 2);
});

test('P4-3 AI farm.compare: evaluates Pareto frontier, support liquidity refresh penalty, and 2-hour sprint yield delta', async () => {
  const scope: ProfileScope = { profileId: 'acc_lotto', region: 'CN' };
  const store = new TelemetryStore(new InMemoryTelemetryAdapter());
  const now = Date.now();

  // Seed 20 independent CASTER draws:
  // - Scarce support (Castoria + MLB Event CE 940001 + NP>=3): hits in only 2 of 20 draws (10% -> ~5 refreshes cold-start)
  // - Abundant support (Castoria + any Event CE 940001): hits in 18 of 20 draws (90% -> ~0.11 refreshes)
  for (let i = 0; i < 20; i += 1) {
    const isScarceHit = i === 18 || i === 19;
    const isAbundantHit = i >= 2;
    const event: SupportLiquiditySnapshotEvent = {
      schemaVersion: 1,
      profileId: scope.profileId,
      server: 'CN',
      observedAt: now - (20 - i) * 3_600_000,
      refreshesUsed: 0,
      scrollsPerformed: 1,
      scanDurationMs: 4_000,
      tabSnapshots: [
        {
          classTab: 'CASTER',
          refreshAttempt: 0,
          listSnapshotDigest: `digest_draw_${i}`,
          topRowDigests: [`top_${i}_0`, `top_${i}_1`, `top_${i}_2`],
          rows: [
            {
              classTab: 'CASTER',
              servantId: 504500,
              formId: null,
              ceId: isAbundantHit ? 940001 : 940999,
              ceMlb: isScarceHit,
              npBucket: isScarceHit ? 3 : 1,
              skill10Mask: 7,
              append2Ten: true,
              classBoardBucket: 0,
              grandBoardBucket: null,
              rowDigest: `row_${i}_0`,
            },
          ],
        },
      ],
    };
    await store.ingestLiquiditySnapshot(event);
  }

  // Seed telemetry for 3 candidate plans on windows_emu:
  // Plan A: 6 bonus CEs (1.0 box/run), 145s base run (excl. scarce support search -> 141s core + 4s measured)
  // Plan B: 5 bonus CEs (0.88 box/run), 92s total (88s core + 4s measured)
  // Plan C: 5 bonus CEs (0.88 box/run), 160s total (dominated by Plan B on speed & tied on bonus)
  const seedPlan = async (planId: string, coreMs: number, supportMs: number, deviceClass: TelemetryDeviceClass = 'windows_emu') => {
    for (let i = 0; i < 5; i += 1) {
      await store.recordRun(
        makeRun({
          runId: `${planId}_run_${i}`,
          profileId: scope.profileId,
          deviceClass,
          questId: '94099900',
          planId,
          planFingerprint: `fp_${planId}`,
          startedAt: now - (10 - i) * 600_000,
          phasesMs: {
            navigation: 0,
            supportSearch: supportMs,
            skillPhase: Math.round(coreMs * 0.25),
            attackAndNp: Math.round(coreMs * 0.55),
            followupExtra: 0,
            settlement: Math.round(coreMs * 0.20),
          },
        }),
      );
    }
  };

  await seedPlan('plan_a', 141_000, 4_000);
  await seedPlan('plan_b', 88_000, 4_000);
  await seedPlan('plan_c', 156_000, 4_000);

  const rt = createFgaaAiRuntime({ telemetryStore: store });
  const scarceCriteria = makeSupportCriteria({
    minNpLevel: 3,
    normalCeCandidates: [{ ceId: 940001, requireMlb: true }],
  });
  const abundantCriteria = makeSupportCriteria({
    minNpLevel: 1,
    normalCeCandidates: [{ ceId: 940001, requireMlb: false }],
  });

  const res = await rt.orchestrator.registry.invoke(
    'farm.compare',
    {
      demands: [{ itemId: '6505', name: '凶骨', deficit: 30 }],
      sprintHours: 2,
      deviceClass: 'windows_emu',
      candidatePlans: [
        {
          planId: 'plan_a',
          name: 'A队（6加成慢队·稀有助战）',
          apCost: 40,
          bonusCeCount: 6,
          baseDropsPerRun: 1,
          dropBonusMultiplier: 1.0,
          boxesPerRun: 1.0,
          bondPerRun: 1200,
          resolvedClassTab: 'CASTER',
          supportCriteria: scarceCriteria,
        },
        {
          planId: 'plan_b',
          name: 'B队（5加成快队·常见助战）',
          apCost: 40,
          bonusCeCount: 5,
          baseDropsPerRun: 1,
          dropBonusMultiplier: 0.88,
          boxesPerRun: 0.88,
          bondPerRun: 1098,
          resolvedClassTab: 'CASTER',
          supportCriteria: abundantCriteria,
        },
        {
          planId: 'plan_c',
          name: 'C队（5加成慢队·劣势）',
          apCost: 40,
          bonusCeCount: 5,
          baseDropsPerRun: 1,
          dropBonusMultiplier: 0.88,
          boxesPerRun: 0.88,
          bondPerRun: 1098,
          resolvedClassTab: 'CASTER',
          supportCriteria: abundantCriteria,
        },
      ],
    },
    {
      scope,
      sessionScope: 'chat',
      artifacts: rt.orchestrator.artifacts,
      allowedTools: new Set(['farm.compare']),
    },
  );

  assert.equal(res.status, 'ok');
  const data = res.data as {
    paretoFrontierIds: string[];
    paretoAnalysis: FarmCompareParetoAnalysis;
  };

  assert.ok(data.paretoAnalysis);
  assert.deepEqual(data.paretoFrontierIds.sort(), ['plan_a', 'plan_b']);
  assert.deepEqual(data.paretoAnalysis.dominatedIds, ['plan_c']);
  assert.equal(data.paretoAnalysis.bestByDropPerApId, 'plan_a');
  assert.equal(data.paretoAnalysis.bestByThroughputId, 'plan_b');

  const evalA = data.paretoAnalysis.plans.find((p) => p.planId === 'plan_a')!;
  const evalB = data.paretoAnalysis.plans.find((p) => p.planId === 'plan_b')!;
  const evalC = data.paretoAnalysis.plans.find((p) => p.planId === 'plan_c')!;

  assert.equal(evalA.dataSource, 'telemetry');
  assert.equal(evalB.dataSource, 'telemetry');
  assert.equal(evalC.isParetoFrontier, false);
  assert.ok(evalC.dominatedByIds.includes('plan_b'));

  // Scarce support on Plan A must impose a significantly larger amortized refresh penalty than abundant Plan B
  assert.ok(
    evalA.amortizedSupportRefreshSec > evalB.amortizedSupportRefreshSec + 20,
    `expected Plan A refresh cost (${evalA.amortizedSupportRefreshSec}s) >> Plan B (${evalB.amortizedSupportRefreshSec}s)`,
  );
  assert.ok(evalB.boxesPerHour > evalA.boxesPerHour);
  assert.ok(evalA.dropPerAp > evalB.dropPerAp);

  // Verify 2-hour sprint comparison accurately quantifies why faster 5-bonus Plan B out-farms slower 6-bonus Plan A
  const sprint = data.paretoAnalysis.sprintComparison!;
  assert.ok(sprint);
  assert.equal(sprint.hours, 2);
  assert.equal(sprint.fasterPlanId, 'plan_b');
  assert.equal(sprint.higherBonusPlanId, 'plan_a');
  assert.equal(sprint.sameWinner, false);
  assert.ok(sprint.durationSavedSecPerRun > 50);
  assert.ok(sprint.expectedRunsDelta > 20);
  assert.ok(sprint.expectedBoxesDelta > 10);
  assert.equal(
    sprint.expectedBoxesDelta,
    Math.round((evalB.sprintProjection.expectedBoxes - evalA.sprintProjection.expectedBoxes) * 100) / 100,
  );
});

test('P4-3 AI farm.compare: falls back cleanly to estimated mode when no telemetry exists', async () => {
  const scope: ProfileScope = { profileId: 'acc_fresh', region: 'JP' };
  const store = new TelemetryStore(new InMemoryTelemetryAdapter());
  const rt = createFgaaAiRuntime({ telemetryStore: store });

  const res = await rt.orchestrator.registry.invoke(
    'farm.compare',
    {
      sprintHours: 2,
      deviceClass: 'android_local',
      candidatePlans: [
        {
          planId: 'est_a',
          name: '估算A队（换人6加成）',
          apCost: 40,
          bonusCeCount: 6,
          boxesPerRun: 1.0,
          estimation: { turnsPlanned: 3, skillCount: 10, orderChangeCount: 1, npCount: 3 },
        },
        {
          planId: 'est_b',
          name: '估算B队（不换人5加成）',
          apCost: 40,
          bonusCeCount: 5,
          boxesPerRun: 0.85,
          estimation: { turnsPlanned: 3, skillCount: 5, orderChangeCount: 0, npCount: 3 },
        },
      ],
    },
    {
      scope,
      sessionScope: 'chat',
      artifacts: rt.orchestrator.artifacts,
      allowedTools: new Set(['farm.compare']),
    },
  );

  assert.equal(res.status, 'ok');
  const data = res.data as { paretoAnalysis: FarmCompareParetoAnalysis };
  assert.equal(data.paretoAnalysis.plans.length, 2);
  for (const plan of data.paretoAnalysis.plans) {
    assert.equal(plan.dataSource, 'estimated');
    assert.equal(plan.sampleCount, 0);
    assert.equal(plan.deviceClass, 'android_local');
    assert.ok(plan.effectiveDurationSec > 0);
  }
  assert.ok(data.paretoAnalysis.sprintComparison !== null);
});
