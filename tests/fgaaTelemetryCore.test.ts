import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyExtendedSupportCriteria } from '../src/fgaa/partyEditorConfig';
import {
  computeRelaxationSuggestions,
  createEmptyLiquidityProfile,
  estimateSupportScarcity,
  ingestSupportLiquiditySnapshot,
  MIN_INDEPENDENT_DRAWS,
} from '../src/fgaa/telemetry/liquidityEstimator';
import { evaluateParetoPlans } from '../src/fgaa/telemetry/paretoCalculator';
import {
  assertNoTelemetryPii,
  InMemoryTelemetryAdapter,
} from '../src/fgaa/telemetry/telemetryBridge';
import {
  ingestRuntimeTelemetryEvent,
  parseRunBreakdownEvent,
  parseSupportLiquidityEvent,
} from '../src/fgaa/telemetry/telemetryIngestion';
import {
  summarizeRunTelemetry,
  TelemetryStore,
  totalPhaseDurationMs,
} from '../src/fgaa/telemetry/telemetryStore';
import type {
  AnonymousSupportRow,
  RunBreakdownRecord,
  SupportLiquiditySnapshotEvent,
  TelemetryDeviceClass,
  TelemetryServer,
} from '../src/fgaa/telemetry/types';
import {
  buildSanitizedUgcTelemetrySummary,
  sanitizeTelemetrySummary,
} from '../src/fgaa/ugc/partySanitizer';
import type { RuntimeEvent } from '../src/fgaa/runtimeEvents';

const DAY_MS = 86_400_000;

function makeRun(overrides: Partial<RunBreakdownRecord> = {}): RunBreakdownRecord {
  return {
    schemaVersion: 1,
    runId: `run-${Math.random().toString(36).slice(2, 10)}`,
    profileId: 'prof-anon-uuid-1',
    server: 'CN',
    deviceClass: 'windows_emu',
    questId: '94099901',
    planId: 'plan-lotto-a',
    planFingerprint: 'fp-v1',
    startedAt: Date.UTC(2026, 11, 20, 12, 0, 0),
    outcome: 'completed',
    turnsActual: 3,
    turnsPlanned: 3,
    supportRefreshCount: 0,
    supportScrollCount: 1,
    phasesMs: {
      navigation: 0,
      supportSearch: 8_000,
      skillPhase: 26_000,
      attackAndNp: 58_000,
      followupExtra: 0,
      settlement: 18_000,
    },
    ...overrides,
  };
}

function makeSupportRow(
  overrides: Partial<AnonymousSupportRow> = {},
): AnonymousSupportRow {
  return {
    classTab: 'CASTER',
    servantId: 504500, // Castoria
    formId: null,
    ceId: 9400001,
    ceMlb: true,
    npBucket: 2,
    skill10Mask: 0b111,
    append2Ten: true,
    classBoardBucket: 1000,
    grandBoardBucket: null,
    ...overrides,
  };
}

function makeLiquidityEvent(
  params: {
    server?: TelemetryServer;
    profileId?: string;
    observedAt: number;
    refreshAttempt?: number;
    listSnapshotDigest: string;
    topRowDigests: string[];
    rows: AnonymousSupportRow[];
    forcedResetPopup?: boolean;
  },
): SupportLiquiditySnapshotEvent {
  return {
    schemaVersion: 1,
    profileId: params.profileId ?? 'prof-anon-uuid-1',
    server: params.server ?? 'CN',
    observedAt: params.observedAt,
    refreshesUsed: params.refreshAttempt ?? 0,
    scrollsPerformed: 1,
    ...(params.forcedResetPopup ? { forcedResetPopup: true } : {}),
    tabSnapshots: [
      {
        classTab: 'CASTER',
        refreshAttempt: params.refreshAttempt ?? 0,
        listSnapshotDigest: params.listSnapshotDigest,
        topRowDigests: params.topRowDigests,
        rows: params.rows,
      },
    ],
  };
}

// ============================================================================
// 1. 10 runs incl. 1 paused 60s (contaminated), 6-phase split, device isolation
// ============================================================================
test('10 runs with 1 contaminated 60s pause: excludes contaminated from clean mean & isolates deviceClass', () => {
  const baseTs = Date.UTC(2026, 11, 20, 10, 0, 0);
  const runs: RunBreakdownRecord[] = [];

  for (let i = 0; i < 9; i += 1) {
    const phasesMs = {
      navigation: i === 0 ? 5_000 : 0,
      supportSearch: 8_000,
      skillPhase: 25_000,
      attackAndNp: 55_000,
      followupExtra: 0,
      settlement: 17_000,
    };
    const rec = makeRun({
      runId: `clean-${i}`,
      startedAt: baseTs + i * 120_000,
      phasesMs,
    });
    const sumPhases = totalPhaseDurationMs(rec.phasesMs);
    const expectedTotal = i === 0 ? 110_000 : 105_000;
    assert.ok(Math.abs(sumPhases - expectedTotal) / expectedTotal < 0.02);
    runs.push(rec);
  }

  // 10th run paused manually for 60s -> contaminated: true
  runs.push(
    makeRun({
      runId: 'paused-1',
      startedAt: baseTs + 9 * 120_000,
      contaminated: true,
      phasesMs: {
        navigation: 0,
        supportSearch: 8_000,
        skillPhase: 85_000, // +60s manual pause
        attackAndNp: 55_000,
        followupExtra: 0,
        settlement: 17_000,
      },
    }),
  );

  // Also add 3 slower Android runs to verify strict deviceClass isolation
  for (let i = 0; i < 3; i += 1) {
    runs.push(
      makeRun({
        runId: `android-${i}`,
        deviceClass: 'android_local',
        startedAt: baseTs + i * 180_000,
        phasesMs: {
          navigation: 0,
          supportSearch: 15_000,
          skillPhase: 38_000,
          attackAndNp: 75_000,
          followupExtra: 0,
          settlement: 22_000,
        },
      }),
    );
  }

  const summaries = summarizeRunTelemetry(runs);
  assert.equal(summaries.length, 2);

  const winSummary = summaries.find((s) => s.deviceClass === 'windows_emu');
  const andSummary = summaries.find((s) => s.deviceClass === 'android_local');
  assert.ok(winSummary);
  assert.ok(andSummary);

  assert.equal(winSummary.sampleCount, 10);
  assert.equal(winSummary.cleanSampleCount, 9);
  assert.equal(winSummary.contaminatedCount, 1);
  assert.equal(winSummary.unattendedRate, 0.9);
  assert.equal(winSummary.actual3TRate, 1);

  // Clean mean duration must NOT be inflated by the 60s pause (mean = (110k + 8*105k)/9 = 105,556ms)
  assert.ok(winSummary.meanDurationMs > 105_000 && winSummary.meanDurationMs < 106_000);
  assert.equal(winSummary.medianDurationMs, 105_000);
  // Sum of mean phases matches meanDurationMs within < 2%
  const sumMeanPhases = totalPhaseDurationMs(winSummary.meanPhasesMs);
  assert.ok(Math.abs(sumMeanPhases - winSummary.meanDurationMs) / winSummary.meanDurationMs < 0.02);

  // Android summary stays isolated at 150s
  assert.equal(andSummary.sampleCount, 3);
  assert.equal(andSummary.meanDurationMs, 150_000);
});

// ============================================================================
// 2. Same-refresh repeated scroll / row observation deduplicated to 1 count
// ============================================================================
test('same-refresh repeated scroll & duplicate rows are deduplicated to a single count', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const targetRow = makeSupportRow({ rowDigest: 'row-castoria-tt-1' });
  const otherRow = makeSupportRow({ servantId: 500800, ceId: 9400002, rowDigest: 'row-waver-1' });

  const event: SupportLiquiditySnapshotEvent = {
    schemaVersion: 1,
    profileId: 'prof-1',
    server: 'JP',
    observedAt: now,
    refreshesUsed: 0,
    scrollsPerformed: 4,
    tabSnapshots: [
      // Same refreshAttempt=0, same classTab='CASTER' observed twice while scrolling back & forth
      {
        classTab: 'CASTER',
        refreshAttempt: 0,
        listSnapshotDigest: 'list-digest-1',
        topRowDigests: ['row-castoria-tt-1', 'row-waver-1'],
        rows: [targetRow, targetRow, otherRow],
      },
      {
        classTab: 'CASTER',
        refreshAttempt: 0,
        listSnapshotDigest: 'list-digest-1',
        topRowDigests: ['row-castoria-tt-1', 'row-waver-1'],
        rows: [targetRow, otherRow],
      },
    ],
  };

  const { profile, classifications } = ingestSupportLiquiditySnapshot(
    createEmptyLiquidityProfile(now),
    event,
  );
  assert.equal(classifications.length, 1);
  assert.equal(classifications[0].drawKind, 'independent_draw');

  const pool = profile.pools['JP::prof-1::CASTER'];
  assert.equal(pool.totalIndependentDraws, 1);
  assert.equal(pool.recentDraws.length, 1);
  assert.equal(pool.recentDraws[0].rows.length, 2);
  for (const bucket of Object.values(pool.buckets)) {
    assert.equal(bucket.longWindowHits, 1);
  }
});

// ============================================================================
// 3. 15 & 30 cached-reuse runs: only 1st is independent_draw; <15 => insufficient_samples
// ============================================================================
test('cached-reuse runs (15 and 30 runs on same cached list) do not inflate draws and stay insufficient_samples', () => {
  const baseTs = Date.UTC(2026, 11, 20, 12, 0, 0);
  let profile = createEmptyLiquidityProfile(baseTs);
  const rareRow = makeSupportRow({ servantId: 504500, ceId: 9401234, ceMlb: true, npBucket: 5 });

  let independentCount = 0;
  let cachedReuseCount = 0;

  for (let i = 0; i < 15; i += 1) {
    const res = ingestSupportLiquiditySnapshot(
      profile,
      makeLiquidityEvent({
        server: 'CN',
        profileId: 'prof-cache',
        observedAt: baseTs + i * 120_000,
        refreshAttempt: 0,
        listSnapshotDigest: 'same-cached-list-digest',
        topRowDigests: ['r1', 'r2', 'r3', 'r4'],
        rows: [rareRow],
      }),
    );
    profile = res.profile;
    if (res.classifications[0].drawKind === 'independent_draw') independentCount += 1;
    else cachedReuseCount += 1;
  }

  assert.equal(independentCount, 1);
  assert.equal(cachedReuseCount, 14);
  const pool = profile.pools['CN::prof-cache::CASTER'];
  assert.equal(pool.totalIndependentDraws, 1);
  assert.equal(pool.totalCachedReuses, 14);

  const criteria = emptyExtendedSupportCriteria({
    servantId: 504500,
    minNpLevel: 5,
    classTab: 'class',
    normalCeCandidates: [{ ceId: 9401234, requireMlb: true }],
  });

  const est15 = estimateSupportScarcity(profile, criteria, {
    server: 'CN',
    profileId: 'prof-cache',
    resolvedClassTab: 'CASTER',
    nowMs: baseTs + 15 * 120_000,
  });
  assert.equal(est15.status, 'insufficient_samples');
  assert.equal(est15.independentDraws, 1);
  assert.equal(est15.minRequiredDraws, MIN_INDEPENDENT_DRAWS);
  assert.equal(est15.hitRate, null);
  assert.equal(est15.reuseStreakAvg, 15);
  assert.equal(est15.cachedReuseDetected, true);

  // Even after 30 total runs reusing the same cached list, still insufficient_samples!
  for (let i = 15; i < 30; i += 1) {
    profile = ingestSupportLiquiditySnapshot(
      profile,
      makeLiquidityEvent({
        server: 'CN',
        profileId: 'prof-cache',
        observedAt: baseTs + i * 120_000,
        refreshAttempt: 0,
        listSnapshotDigest: 'same-cached-list-digest',
        topRowDigests: ['r1', 'r2', 'r3', 'r4'],
        rows: [rareRow],
      }),
    ).profile;
  }

  const est30 = estimateSupportScarcity(profile, criteria, {
    server: 'CN',
    profileId: 'prof-cache',
    resolvedClassTab: 'CASTER',
    nowMs: baseTs + 30 * 120_000,
  });
  assert.equal(est30.status, 'insufficient_samples');
  assert.equal(est30.independentDraws, 1);
  assert.equal(est30.hitRate, null);
  assert.equal(est30.reuseStreakAvg, 30);
});

// ============================================================================
// 4. 15 consecutive post-battle auto-refresh runs: all 15 independent, L_reuse=1
// ============================================================================
test('15 post-battle auto-refresh runs with distinct digests: all 15 independent_draw and L_reuse=1 without server hardcoding', () => {
  for (const server of ['CN', 'JP'] as TelemetryServer[]) {
    const baseTs = Date.UTC(2026, 11, 20, 12, 0, 0);
    let profile = createEmptyLiquidityProfile(baseTs);

    for (let i = 0; i < 15; i += 1) {
      const hasMatch = i % 3 === 0; // 5/15 = 33.3%
      const row = hasMatch
        ? makeSupportRow({ servantId: 504500, ceId: 9400001, ceMlb: true, rowDigest: `hit-${i}` })
        : makeSupportRow({ servantId: 500800, ceId: 9400099, ceMlb: false, rowDigest: `miss-${i}` });
      const res = ingestSupportLiquiditySnapshot(
        profile,
        makeLiquidityEvent({
          server,
          profileId: 'prof-auto',
          observedAt: baseTs + i * 120_000,
          refreshAttempt: 0,
          listSnapshotDigest: `distinct-list-${i}`,
          topRowDigests: [`topA-${i}`, `topB-${i}`, `topC-${i}`],
          rows: [row],
        }),
      );
      assert.equal(res.classifications[0].drawKind, 'independent_draw');
      profile = res.profile;
    }

    const criteria = emptyExtendedSupportCriteria({
      servantId: 504500,
      classTab: 'class',
      normalCeCandidates: [{ ceId: 9400001, requireMlb: true }],
    });
    const est = estimateSupportScarcity(profile, criteria, {
      server,
      profileId: 'prof-auto',
      resolvedClassTab: 'CASTER',
      nowMs: baseTs + 15 * 120_000,
    });
    assert.equal(est.status, 'ready');
    assert.equal(est.independentDraws, 15);
    assert.equal(est.reuseStreakAvg, 1);
    assert.equal(est.cachedReuseDetected, false);
    assert.ok(est.hitRate !== null && Math.abs(est.hitRate - 1 / 3) < 0.02);
    assert.ok(est.coldStartRefreshes !== null && Math.abs(est.coldStartRefreshes - 2) < 0.15);
    assert.equal(est.amortizedRefreshesPerRun, est.coldStartRefreshes);
  }
});

// ============================================================================
// 5. Zero PII in telemetry storage, ingestion, and P4-6 UGC sanitizer
// ============================================================================
test('zero PII guard rejects friend names/UIDs/paths and sanitizer strips sensitive fields', async () => {
  const adapter = new InMemoryTelemetryAdapter();
  const store = new TelemetryStore(adapter);

  // Direct PII rejection in persistence layer
  assert.throws(
    () => assertNoTelemetryPii({ friendName: 'MasterAlice' }),
    /TELEMETRY_PII_REJECTED/,
  );
  assert.throws(
    () => assertNoTelemetryPii({ nested: { playerUid: '100,200,300' } }),
    /TELEMETRY_PII_REJECTED/,
  );
  assert.throws(
    () => assertNoTelemetryPii({ path: 'C:\\Users\\alice\\fgaa\\shot.png' }),
    /TELEMETRY_PII_REJECTED/,
  );
  assert.throws(
    () => assertNoTelemetryPii({ path: '/storage/emulated/0/DCIM/shot.png' }),
    /TELEMETRY_PII_REJECTED/,
  );

  // Runtime event ingestion strictly strips PII fields even if an upstream event carried extra fields
  const dirtyLiquidityEvent: RuntimeEvent = {
    protocol: 1,
    event: 'log',
    runId: '12345678-1234-1234-1234-123456789abc',
    nativeTaskId: 1,
    sequence: 5,
    time: '2026-12-26T00:00:00Z',
    payload: {
      code: 'SupportLiquiditySnapshot',
      snapshot: {
        schemaVersion: 1,
        profileId: 'prof-clean',
        server: 'CN',
        observedAt: Date.UTC(2026, 11, 26),
        refreshesUsed: 0,
        scrollsPerformed: 1,
        friendName: 'LEAKED_FRIEND',
        tabSnapshots: [
          {
            classTab: 'CASTER',
            refreshAttempt: 0,
            listSnapshotDigest: 'dig-1',
            topRowDigests: ['r1'],
            rows: [
              {
                classTab: 'CASTER',
                servantId: 504500,
                formId: null,
                ceId: 9400001,
                ceMlb: true,
                npBucket: 2,
                skill10Mask: 7,
                append2Ten: true,
                classBoardBucket: 1000,
                grandBoardBucket: null,
                friendName: 'SECRET_FRIEND_NAME',
                rawOcrTexts: ['Lv.90 好友名'],
                screenshotPath: 'C:\\Users\\alice\\shot.png',
              },
            ],
          },
        ],
      },
    },
  };

  const parsedLiq = parseSupportLiquidityEvent(dirtyLiquidityEvent);
  assert.ok(parsedLiq);
  const serializedLiq = JSON.stringify(parsedLiq);
  assert.ok(!serializedLiq.includes('SECRET_FRIEND_NAME'));
  assert.ok(!serializedLiq.includes('LEAKED_FRIEND'));
  assert.ok(!serializedLiq.includes('rawOcrTexts'));
  assert.ok(!serializedLiq.includes('C:\\\\Users'));
  assert.doesNotThrow(() => assertNoTelemetryPii(parsedLiq));

  await ingestRuntimeTelemetryEvent(dirtyLiquidityEvent, store);
  const savedLiq = await adapter.loadLiquidity();
  assert.ok(savedLiq);
  assert.doesNotThrow(() => assertNoTelemetryPii(savedLiq));

  // UGC P4-6 telemetry summary sanitizer strictly whitelists 6 fields
  const sanitized = sanitizeTelemetrySummary({
    runsCompleted: 142,
    actual3TRate: 0.993,
    medianDurationSec: 104,
    avgSupportRefreshes: 0.4,
    deviceClass: 'windows_emu',
    server: 'CN',
    runId: 'should-be-stripped',
    profileId: 'should-be-stripped',
    startedAt: 1798243200000,
    friendName: 'should-be-stripped',
  });
  assert.deepEqual(sanitized, {
    runsCompleted: 142,
    actual3TRate: 0.993,
    medianDurationSec: 104,
    avgSupportRefreshes: 0.4,
    deviceClass: 'windows_emu',
    server: 'CN',
  });
  assert.deepEqual(Object.keys(sanitized!).sort(), [
    'actual3TRate',
    'avgSupportRefreshes',
    'deviceClass',
    'medianDurationSec',
    'runsCompleted',
    'server',
  ]);

  // Also test building directly from RunTelemetrySummary
  const summary = summarizeRunTelemetry([makeRun({ server: 'JP', deviceClass: 'android_vdisplay' })])[0];
  const ugcFromSummary = buildSanitizedUgcTelemetrySummary(summary);
  assert.ok(ugcFromSummary);
  assert.equal(ugcFromSummary.server, 'JP');
  assert.equal(ugcFromSummary.deviceClass, 'android_vdisplay');
  assert.equal(ugcFromSummary.runsCompleted, 1);
});

// ============================================================================
// 6. Pareto frontier: Plan A (6 bonus, 145s) vs Plan B (5 bonus, 92s) vs Plan C (5 bonus, 160s)
// ============================================================================
test('Pareto frontier marks Plan A (Drop/AP) and Plan B (Throughput) on frontier, dominates Plan C, and computes exact 2h delta', () => {
  const makeSummary = (planId: string, sec: number): ReturnType<typeof summarizeRunTelemetry>[number] =>
    summarizeRunTelemetry([
      makeRun({
        planId,
        phasesMs: {
          navigation: 0,
          supportSearch: 10_000,
          skillPhase: 20_000,
          attackAndNp: Math.max(10_000, sec * 1000 - 45_000),
          followupExtra: 0,
          settlement: 15_000,
        },
      }),
    ])[0];

  const comparison = evaluateParetoPlans(
    [
      {
        planId: 'plan-a',
        name: 'Plan A (6 Bonus Slow)',
        apCost: 40,
        bonusCeCount: 6,
        baseDropsPerRun: 1,
        boxesPerRun: 0.48,
        bondPerRun: 1500,
        telemetry: makeSummary('plan-a', 145),
      },
      {
        planId: 'plan-b',
        name: 'Plan B (5 Bonus Fast)',
        apCost: 40,
        bonusCeCount: 5,
        baseDropsPerRun: 1,
        boxesPerRun: 0.42,
        bondPerRun: 1500,
        telemetry: makeSummary('plan-b', 92),
      },
      {
        planId: 'plan-c',
        name: 'Plan C (5 Bonus Slow - Dominated)',
        apCost: 40,
        bonusCeCount: 5,
        baseDropsPerRun: 1,
        boxesPerRun: 0.42,
        bondPerRun: 1500,
        telemetry: makeSummary('plan-c', 160),
      },
    ],
    { sprintHours: 2 },
  );

  assert.deepEqual(comparison.frontierIds.sort(), ['plan-a', 'plan-b']);
  assert.deepEqual(comparison.dominatedIds, ['plan-c']);
  assert.equal(comparison.bestByDropPerApId, 'plan-a');
  assert.equal(comparison.bestByThroughputId, 'plan-b');

  const evalA = comparison.evaluations.find((e) => e.planId === 'plan-a')!;
  const evalB = comparison.evaluations.find((e) => e.planId === 'plan-b')!;
  const evalC = comparison.evaluations.find((e) => e.planId === 'plan-c')!;

  assert.equal(evalA.isParetoFrontier, true);
  assert.equal(evalB.isParetoFrontier, true);
  assert.equal(evalC.isParetoFrontier, false);
  assert.ok(evalC.dominatedByIds.includes('plan-b'));
  assert.ok(evalC.dominatedByIds.includes('plan-a'));

  // Exact 2-hour sprint yield verification:
  // Plan A: 7200 / 145 = 49.655 runs -> 49.655 * 0.48 = 23.83 boxes
  // Plan B: 7200 / 92  = 78.261 runs -> 78.261 * 0.42 = 32.87 boxes
  // Delta = +9.04 boxes in favor of Plan B!
  assert.ok(Math.abs(evalA.sprintProjection.expectedBoxes - (7200 / 145) * 0.48) < 0.05);
  assert.ok(Math.abs(evalB.sprintProjection.expectedBoxes - (7200 / 92) * 0.42) < 0.05);
  assert.ok(evalB.sprintProjection.expectedBoxes > evalA.sprintProjection.expectedBoxes + 8.5);

  // Also verify explicit 'estimated' mode when telemetry is absent
  const estComp = evaluateParetoPlans([
    {
      planId: 'est-1',
      name: 'Estimated Plan',
      apCost: 40,
      bonusCeCount: 5,
      estimation: { turnsPlanned: 3, skillCount: 7, orderChangeCount: 1, npCount: 3 },
    },
  ]);
  assert.equal(estComp.evaluations[0].dataSource, 'estimated');
  assert.ok(estComp.evaluations[0].effectiveDurationSec > 60);
});

// ============================================================================
// 7. 7-day / 3-day-half-life EWMA reflects new event CE over 30-day stale data
//    + single-dimension relaxation sensitivity analysis
// ============================================================================
test('7d 3-day-half-life EWMA reflects new event CE landscape & relaxation sensitivity ranks lift', () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  let profile = createEmptyLiquidityProfile(now - 25 * DAY_MS);

  // 20 old draws (20-25 days ago) had OLD event CE 9400001 and ZERO new event CE 9409999
  for (let i = 0; i < 20; i += 1) {
    const ts = now - (25 - i * 0.2) * DAY_MS;
    profile = ingestSupportLiquiditySnapshot(
      profile,
      makeLiquidityEvent({
        server: 'JP',
        profileId: 'prof-ewma',
        observedAt: ts,
        listSnapshotDigest: `old-${i}`,
        topRowDigests: [`old-top-${i}`],
        rows: [
          makeSupportRow({
            servantId: 504500,
            ceId: 9400001,
            ceMlb: true,
            npBucket: 2,
            rowDigest: `old-r-${i}`,
          }),
        ],
      }),
    ).profile;
  }

  // Over the last 6 days (new event!), MLB rate rises as the event progresses:
  // - 16/20 (i >= 4) have NEW event CE 9409999
  // - 10/20 (i >= 10, concentrated in the most recent 3 days) are MLB
  // - 2/20  (i >= 18) are NP3+ MLB
  for (let i = 0; i < 20; i += 1) {
    const ts = now - (6 - i * 0.28) * DAY_MS;
    const hasNewCe = i >= 4;
    const isMlb = i >= 10;
    const isNp3 = i >= 18;
    profile = ingestSupportLiquiditySnapshot(
      profile,
      makeLiquidityEvent({
        server: 'JP',
        profileId: 'prof-ewma',
        observedAt: ts,
        listSnapshotDigest: `new-${i}`,
        topRowDigests: [`new-top-${i}`],
        rows: [
          makeSupportRow({
            servantId: 504500,
            ceId: hasNewCe ? 9409999 : 9400001,
            ceMlb: isMlb,
            npBucket: isNp3 ? 3 : 2,
            append2Ten: i >= 8,
            rowDigest: `new-r-${i}`,
          }),
        ],
      }),
    ).profile;
  }

  const newEventStrictCriteria = emptyExtendedSupportCriteria({
    servantId: 504500,
    minNpLevel: 3,
    classTab: 'class',
    normalCeCandidates: [{ ceId: 9409999, requireMlb: true }],
  });

  const newEventRelaxedNp = emptyExtendedSupportCriteria({
    servantId: 504500,
    minNpLevel: 2,
    classTab: 'class',
    normalCeCandidates: [{ ceId: 9409999, requireMlb: true }],
  });

  // Recent 7d EWMA must reflect the new event (~40-55% for NP2+ MLB new CE), NOT dragged down to 25% by 20 stale old draws
  const estRecent = estimateSupportScarcity(profile, newEventRelaxedNp, {
    server: 'JP',
    profileId: 'prof-ewma',
    resolvedClassTab: 'CASTER',
    nowMs: now,
    preferredWindow: 'recent_7d_ewma',
  });
  const estLong = estimateSupportScarcity(profile, newEventRelaxedNp, {
    server: 'JP',
    profileId: 'prof-ewma',
    resolvedClassTab: 'CASTER',
    nowMs: now,
    preferredWindow: 'long_30d',
  });

  assert.equal(estRecent.status, 'ready');
  assert.equal(estRecent.windowUsed, 'recent_7d_ewma');
  assert.equal(estLong.windowUsed, 'long_30d');
  assert.ok(estRecent.hitRate !== null && estLong.hitRate !== null);
  // Long 30d window averages 10 / 40 = 0.25, whereas recent 7d EWMA sees the new event cleanly higher
  assert.ok(estRecent.hitRate > estLong.hitRate + 0.1);

  // Single-dimension relaxation sensitivity on strict criteria (NP3 + MLB new CE)
  const suggestions = computeRelaxationSuggestions(profile, newEventStrictCriteria, {
    server: 'JP',
    profileId: 'prof-ewma',
    resolvedClassTab: 'CASTER',
    nowMs: now,
  });
  assert.ok(suggestions.length >= 1);
  const npRelax = suggestions.find((s) => s.dimension === 'minNpLevel' && s.toValue === 2);
  assert.ok(npRelax);
  assert.ok(npRelax.hitRateLift > 0.2);
  assert.deepEqual(npRelax.patch, { minNpLevel: 2 });
});

// ============================================================================
// 8. RunBreakdown ingestion, compaction + monthly rollup, and clear-all privacy API
// ============================================================================
test('RunBreakdown event ingestion, 180d/maxLines compaction rollup, and clear scopes', async () => {
  const now = Date.UTC(2026, 11, 26, 0, 0, 0);
  const adapter = new InMemoryTelemetryAdapter({
    retentionDays: 180,
    maxLines: 3,
    now: () => now,
  });
  const store = new TelemetryStore(adapter);

  const makeEvent = (runId: string, startedAt: number): RuntimeEvent => ({
    protocol: 1,
    event: 'log',
    runId: '12345678-1234-1234-1234-123456789abc',
    nativeTaskId: 1,
    sequence: 2,
    time: new Date(startedAt).toISOString(),
    payload: {
      code: 'RunBreakdown',
      record: {
        schemaVersion: 1,
        runId,
        profileId: 'prof-1',
        server: 'CN',
        deviceClass: 'windows_emu' as TelemetryDeviceClass,
        questId: '94099901',
        planId: 'plan-1',
        planFingerprint: 'fp-1',
        startedAt,
        outcome: 'completed',
        turnsActual: 3,
        turnsPlanned: 3,
        supportRefreshCount: 1,
        supportScrollCount: 2,
        phasesMs: {
          navigation: 0,
          supportSearch: 10_000,
          skillPhase: 25_000,
          attackAndNp: 50_000,
          followupExtra: 0,
          settlement: 15_000,
        },
        friendName: 'MUST_BE_STRIPPED',
      },
    },
  });

  const parsed = parseRunBreakdownEvent(makeEvent('r-check', now));
  assert.ok(parsed);
  assert.ok(!JSON.stringify(parsed).includes('MUST_BE_STRIPPED'));

  // Ingest 1 expired run (>180d) + 4 recent runs with maxLines=3 -> 2 rolled up, 3 retained
  await ingestRuntimeTelemetryEvent(makeEvent('r-old', now - 200 * DAY_MS), store);
  for (let i = 0; i < 4; i += 1) {
    await ingestRuntimeTelemetryEvent(makeEvent(`r-new-${i}`, now - (4 - i) * 60_000), store);
  }

  const queried = await store.queryRuns();
  assert.equal(queried.runs.length, 3);
  assert.equal(queried.rollups.length, 2);
  assert.equal(
    queried.rollups.reduce((acc, r) => acc + r.totalRuns, 0),
    2,
  );

  // Clear runs only vs clear all
  const afterRunsClear = await store.clear('runs');
  assert.equal(afterRunsClear.runCount, 0);
  assert.equal(afterRunsClear.rollupCount, 0);
  const afterAllClear = await store.clear('all');
  assert.equal(afterAllClear.independentDrawCount, 0);
});
