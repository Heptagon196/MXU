import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFga, type FgaConfig } from '../../src/fgaa/battleLibrary';
import { AccountSnapshotStore, type ProfileAccountSnapshot } from '../../src/fgaa/ai/accountSnapshot';
import { RUNTIME_CAPABILITY_MANIFEST_VERSION } from '../../src/fgaa/stress/capabilities';
import type { StressReport } from '../../src/fgaa/stress/types';
import type { SupportLiquidityDrawRecord, SupportLiquidityProfile } from '../../src/fgaa/telemetry/types';
import {
  extractOnlinePartyMeta,
  sanitizeVerificationMeta,
} from '../../src/fgaa/ugc/partySanitizer';
import {
  computePartyBoxFit,
  rankCollectionPreviewItems,
  rankPlazaDiscussions,
} from '../../src/fgaa/ugc/plazaRanker';
import type {
  GitHubRepoCollectionPreviewItem,
  LocalVerificationVerdict,
  UgcDiscussionSummary,
  UgcVerificationMeta,
} from '../../src/fgaa/ugc/types';
import {
  applyBoxSnapshotToFormation,
  buildVerificationMetaFromStress,
  buildWaivedVerificationMeta,
  computeUgcPlanFingerprint,
  computeVerificationProofDigest,
  evaluatePublishVerificationGate,
  getInitialVerificationStatus,
  MemoryLocalVerdictCache,
  verifyRemotePartyLocally,
} from '../../src/fgaa/ugc/verificationEngine';

function makePartyConfig(overrides?: {
  name?: string;
  cmd?: string;
  svt1?: number;
  svt2?: number;
  svt3?: number;
  ce1?: number;
  classBoardSquares?: number[];
  grandClassBoardSquares?: number[];
}): FgaConfig {
  const svt1 = overrides?.svt1 ?? 105600;
  const svt2 = overrides?.svt2 ?? 504500;
  const svt3 = overrides?.svt3 ?? 504500;
  const ce1 = overrides?.ce1 ?? 940010;
  return validateFga({
    autoskill_name: overrides?.name ?? '剑美杜莎 90++ 3T',
    autoskill_cmd: overrides?.cmd ?? 'a1,b2,c3,4,#,5,#,6',
    autoskill_notes: '稳定 3T 攻略',
    battle_config_server: 'Cn',
    support_friend_names_list: [],
    fgaa_chaldea: {
      version: 1,
      region: 'cn',
      quest: { id: 9409901, phase: 3, enemyHash: 'enemy_hash_v1' },
      formation: {
        version: 1,
        supportSlot: 2,
        mysticCode: { id: 2, level: 10 },
        slots: [
          {
            svtId: svt1,
            ceId: ce1,
            lv: 90,
            limitCount: 4,
            tdLv: 2,
            atkFou: 1000,
            hpFou: 1000,
            ceLv: 100,
            ceLimitBreak: true,
            skillLvs: [10, 10, 10],
            appendLvs: [0, 10, 0, 0, 0],
            cardStrengthens: [0, 0, 0, 0, 0],
            classBoardSquares: overrides?.classBoardSquares ?? [],
            grandClassBoardSquares: overrides?.grandClassBoardSquares ?? [],
          },
          {
            svtId: svt2,
            ceId: 940500,
            lv: 90,
            limitCount: 4,
            tdLv: 1,
            atkFou: 1000,
            hpFou: 1000,
            ceLv: 20,
            ceLimitBreak: false,
            skillLvs: [10, 10, 10],
            appendLvs: [0, 0, 0, 0, 0],
            cardStrengthens: [0, 0, 0, 0, 0],
          },
          {
            svtId: svt3,
            ceId: 940500,
            lv: 90,
            limitCount: 4,
            tdLv: 1,
            atkFou: 1000,
            hpFou: 1000,
            ceLv: 20,
            ceLimitBreak: true,
            skillLvs: [10, 10, 10],
            appendLvs: [0, 0, 0, 0, 0],
            cardStrengthens: [0, 0, 0, 0, 0],
          },
          {
            svtId: null,
            ceId: null,
            lv: null,
            limitCount: null,
            tdLv: null,
            atkFou: null,
            hpFou: null,
            ceLv: null,
            ceLimitBreak: null,
            skillLvs: [null, null, null],
            appendLvs: [null, null, null, null, null],
            cardStrengthens: [null, null, null, null, null],
          },
          {
            svtId: null,
            ceId: null,
            lv: null,
            limitCount: null,
            tdLv: null,
            atkFou: null,
            hpFou: null,
            ceLv: null,
            ceLimitBreak: null,
            skillLvs: [null, null, null],
            appendLvs: [null, null, null, null, null],
            cardStrengthens: [null, null, null, null, null],
          },
          {
            svtId: null,
            ceId: null,
            lv: null,
            limitCount: null,
            tdLv: null,
            atkFou: null,
            hpFou: null,
            ceLv: null,
            ceLimitBreak: null,
            skillLvs: [null, null, null],
            appendLvs: [null, null, null, null, null],
            cardStrengthens: [null, null, null, null, null],
          },
        ],
      },
    },
  });
}

function makeFakeStressReport(params: {
  planId?: string;
  profile?: 'fast' | 'standard' | 'exhaustive';
  simPassRate: number;
  execSafePassRate?: number;
  totalScenarios?: number;
  chaldeaDataVersion?: string;
}): StressReport {
  const profile = params.profile ?? 'standard';
  const totalScenarios =
    params.totalScenarios ?? (profile === 'exhaustive' ? 3003 : profile === 'standard' ? 1000 : 256);
  const dataVer = params.chaldeaDataVersion ?? '2026-12-20-cn';
  return {
    schemaVersion: 1,
    planId: params.planId ?? 'plan-1',
    createdAt: '2026-12-26T00:00:00.000Z',
    fingerprint: {
      planId: params.planId ?? 'plan-1',
      planHash: 'a'.repeat(64),
      chaldeaDataVersion: dataVer,
      accountSnapshotVersion: '0',
      profile,
      capabilityVersion: RUNTIME_CAPABILITY_MANIFEST_VERSION,
      fingerprint: 'b'.repeat(64),
    },
    chaldeaDataVersion: dataVer,
    capabilityVersion: RUNTIME_CAPABILITY_MANIFEST_VERSION,
    profile,
    totalScenarios,
    uniqueKernelExecutions: 12,
    simPassRate: params.simPassRate,
    execSafePassRate: params.execSafePassRate ?? params.simPassRate,
    worstTurns: 3,
    avgTurns: 3,
    wavePassRates: [
      { wave: 1, simPassRate: 1, execSafePassRate: 1, evaluatedCount: totalScenarios },
      { wave: 2, simPassRate: 1, execSafePassRate: 1, evaluatedCount: totalScenarios },
      {
        wave: 3,
        simPassRate: params.simPassRate,
        execSafePassRate: params.execSafePassRate ?? params.simPassRate,
        evaluatedCount: totalScenarios,
      },
    ],
    turnDistribution: [{ turns: 3, count: totalScenarios, probability: 1 }],
    failureClusters: [],
    capabilitySummary: {
      tier: 'P0',
      liveExecutable: true,
      capabilityVersion: RUNTIME_CAPABILITY_MANIFEST_VERSION,
      usedConditions: [],
      unsupportedConditions: [],
      unsupportedInstructions: [],
    },
    elapsedMs: 42,
  };
}

function makeAccountSnapshot(params: {
  ownedServants: Array<{ svtId: number; np?: number; lv?: number; skills?: [number, number, number] }>;
  ownedCeIds?: number[];
}): ProfileAccountSnapshot {
  const store = new AccountSnapshotStore();
  const scope = { profileId: 'user-box-1', region: 'CN' as const };
  return store.mergePartialScan(scope, {
    scanBatchId: 'batch-1',
    observedAt: '2026-12-26T00:00:00.000Z',
    source: 'chaldea_import',
    servants: params.ownedServants.map((s, idx) => ({
      instanceId: `svt_${s.svtId}_${idx}`,
      servantId: s.svtId,
      name: `Servant ${s.svtId}`,
      level: s.lv ?? 90,
      ascension: 4,
      npLevel: s.np ?? 2,
      skills: s.skills ?? [10, 10, 10],
      appendSkills: [0, 10, 0, 0, 0],
      fouAtk: 1000,
      fouHp: 1000,
      meta: {
        source: 'chaldea_import',
        observedAt: '2026-12-26T00:00:00.000Z',
        confidence: 1,
      },
    })),
    craftEssences: (params.ownedCeIds ?? []).map((ceId, idx) => ({
      instanceId: `ce_${ceId}_${idx}`,
      ceId,
      name: `CE ${ceId}`,
      level: 100,
      mlb: true,
      count: 1,
      meta: {
        source: 'chaldea_import',
        observedAt: '2026-12-26T00:00:00.000Z',
        confidence: 1,
      },
    })),
  });
}

function makeLiquidityProfile(params: {
  server: 'CN' | 'JP';
  profileId: string;
  drawsPerServant: Array<{ servantId: number; hitsOutOf20: number }>;
}): SupportLiquidityProfile {
  const now = Date.now();
  const draws: SupportLiquidityDrawRecord[] = [];
  for (let i = 0; i < 20; i += 1) {
    const rows = params.drawsPerServant
      .filter((entry) => i < entry.hitsOutOf20)
      .map((entry) => ({
        servantId: entry.servantId,
        formId: '0',
        ceId: 940500,
        ceMlb: true,
        npBucket: 2,
        skill10Mask: 7,
        append2Ten: true,
        classBoardBucket: 0,
        grandBoardBucket: null,
      }));
    draws.push({
      observedAt: now - (20 - i) * 60_000,
      drawKind: 'independent_draw',
      matchedBucketKeys: rows.map((r) => `b_${r.servantId}`),
      rows,
    });
  }
  return {
    schemaVersion: 1,
    updatedAt: now,
    pools: {
      [`${params.server}::${params.profileId}::ALL`]: {
        classTab: 'ALL',
        totalIndependentDraws: 20,
        totalCachedReuses: 10,
        forcedResetCount: 0,
        recentEwmaDraws: 20,
        lastEwmaUpdatedAt: now,
        lastListSnapshotDigest: 'dig-latest',
        lastTopRowDigests: ['r1'],
        currentReuseStreak: 2,
        completedReuseStreaks: 4,
        avgReuseStreak: 2,
        avgScanDurationMs: 4000,
        recentDraws: draws,
        buckets: {},
      },
    },
  };
}

// ============================================================================
// 1. Tamper Detection: passRate 0.62 -> 1.00 => red `mismatch` with real recomputed rate
// ============================================================================

test('P4-6a: detects tampered remote passRate (0.62 -> 1.00) as mismatch and shows real actualPassRate', async () => {
  const config = makePartyConfig();
  const realReport = makeFakeStressReport({
    simPassRate: 0.62,
    execSafePassRate: 0.62,
    chaldeaDataVersion: '2026-12-20-cn',
  });
  const honestMeta = buildVerificationMetaFromStress({
    stressReport: realReport,
    config,
    chaldeaDataVersion: '2026-12-20-cn',
  });

  // Malicious author edits JSON passRate from 0.62 to 1.00 (both without AND with recomputed digest)
  const tamperedWithoutRehash: UgcVerificationMeta = {
    ...honestMeta,
    simulationProof: {
      ...honestMeta.simulationProof!,
      passRate: 1.0,
      execSafePassRate: 1.0,
    },
  };

  // Remote badge MUST start untrusted as unverified_claim
  assert.equal(getInitialVerificationStatus(tamperedWithoutRehash), 'unverified_claim');

  const cache = new MemoryLocalVerdictCache();
  const verdict1 = await verifyRemotePartyLocally({
    itemId: 'disc-fraud-1',
    config,
    verification: tamperedWithoutRehash,
    currentChaldeaDataVersion: '2026-12-20-cn',
    cache,
    runStress: async () => realReport,
  });

  assert.equal(verdict1.status, 'mismatch');
  assert.equal(verdict1.claimedPassRate, 1.0);
  assert.equal(verdict1.actualPassRate, 0.62);
  assert.ok(verdict1.mismatchReasons.includes('proof_digest_tampered'));
  assert.ok(verdict1.mismatchReasons.includes('pass_rate_below_claim'));

  // Even if attacker recomputes proofDigest to match fake 1.00, local recompute still catches mismatch!
  const fakeProofBase = {
    schemaVersion: 1 as const,
    chaldeaDataVersion: '2026-12-20-cn',
    capabilityVersion: RUNTIME_CAPABILITY_MANIFEST_VERSION,
    profile: honestMeta.simulationProof!.profile,
    sampleCount: honestMeta.simulationProof!.sampleCount,
    passRate: 1.0,
    execSafePassRate: 1.0,
    assumedRequirements: honestMeta.simulationProof!.assumedRequirements,
    planFingerprint: honestMeta.simulationProof!.planFingerprint,
  };
  const forgedMeta: UgcVerificationMeta = {
    ...honestMeta,
    simulationProof: {
      ...honestMeta.simulationProof!,
      passRate: 1.0,
      execSafePassRate: 1.0,
      proofDigest: computeVerificationProofDigest(fakeProofBase),
    },
  };

  // Even with a maxed local Box, fraud MUST NEVER be masked as fits_my_box!
  const box = makeAccountSnapshot({
    ownedServants: [
      { svtId: 105600, np: 5, lv: 120 },
      { svtId: 504500, np: 5, lv: 100 },
    ],
  });
  const verdict2 = await verifyRemotePartyLocally({
    itemId: 'disc-fraud-2',
    config,
    verification: forgedMeta,
    currentChaldeaDataVersion: '2026-12-20-cn',
    accountSnapshot: box,
    cache,
    runStress: async ({ input }) =>
      input.planId.endsWith(':box')
        ? makeFakeStressReport({ simPassRate: 1.0 })
        : makeFakeStressReport({ simPassRate: 0.62 }),
  });

  assert.equal(verdict2.status, 'mismatch');
  assert.equal(verdict2.actualPassRate, 0.62);
  assert.equal(verdict2.boxPassRate, null);
  assert.ok(verdict2.mismatchReasons.includes('pass_rate_below_claim'));
});

test('P4-6a: detects undeclared order change and undeclared class board assumptions as mismatch', async () => {
  const config = makePartyConfig({
    cmd: 'a1,x11,b2,4,#,5,#,6',
    classBoardSquares: [101, 102, 103, 104],
  });
  const report = makeFakeStressReport({ simPassRate: 0.996, execSafePassRate: 0.996 });
  const deceptiveMeta = buildVerificationMetaFromStress({
    stressReport: report,
    config,
    chaldeaDataVersion: '2026-12-20-cn',
    assumedRequirements: {
      classBoardMin: {},
      grandBoardMin: 0,
      usesCritLuck: false,
      requiresOrderChange: false,
    },
  });

  const verdict = await verifyRemotePartyLocally({
    itemId: 'disc-undeclared',
    config,
    verification: deceptiveMeta,
    currentChaldeaDataVersion: '2026-12-20-cn',
    cache: new MemoryLocalVerdictCache(),
    runStress: async () => report,
  });

  assert.equal(verdict.status, 'mismatch');
  assert.ok(verdict.mismatchReasons.includes('undeclared_order_change'));
  assert.ok(verdict.mismatchReasons.includes('undeclared_class_board'));
});

// ============================================================================
// 2. Honest Verification Lifecycle: unverified_claim -> verified -> fits_my_box & stale
// ============================================================================

test('P4-6a: honest proof transitions unverified_claim -> verified -> fits_my_box, and data drift yields stale', async () => {
  const config = makePartyConfig();
  const report = makeFakeStressReport({
    simPassRate: 0.996,
    execSafePassRate: 0.996,
    chaldeaDataVersion: '2026-12-20-cn',
  });
  const meta = buildVerificationMetaFromStress({
    stressReport: report,
    config,
    chaldeaDataVersion: '2026-12-20-cn',
  });

  assert.equal(getInitialVerificationStatus(meta), 'unverified_claim');

  // 2a. Data version drift -> stale (without calling stress runner)
  let stressCalled = 0;
  const staleVerdict = await verifyRemotePartyLocally({
    itemId: 'disc-honest',
    config,
    verification: meta,
    currentChaldeaDataVersion: '2026-12-26-cn',
    cache: new MemoryLocalVerdictCache(),
    runStress: async () => {
      stressCalled += 1;
      return report;
    },
  });
  assert.equal(staleVerdict.status, 'stale');
  assert.equal(stressCalled, 0);
  assert.ok(staleVerdict.mismatchReasons.includes('chaldea_data_version_changed'));

  // 2b. Same data version without Box -> verified (green)
  const verifiedVerdict = await verifyRemotePartyLocally({
    itemId: 'disc-honest',
    config,
    verification: meta,
    currentChaldeaDataVersion: '2026-12-20-cn',
    cache: new MemoryLocalVerdictCache(),
    runStress: async () => report,
  });
  assert.equal(verifiedVerdict.status, 'verified');
  assert.equal(verifiedVerdict.actualPassRate, 0.996);
  assert.deepEqual(verifiedVerdict.mismatchReasons, []);

  // 2c. Same data version WITH user Box covering all own slots & >= 0.95 pass rate -> fits_my_box (blue)
  const userBox = makeAccountSnapshot({
    ownedServants: [
      { svtId: 105600, np: 3, lv: 100, skills: [10, 10, 10] },
      { svtId: 504500, np: 2, lv: 90, skills: [10, 10, 10] },
    ],
    ownedCeIds: [940010, 940500],
  });
  let sawSubstitutedLevel100 = false;
  const boxVerdict = await verifyRemotePartyLocally({
    itemId: 'disc-honest',
    config,
    verification: meta,
    currentChaldeaDataVersion: '2026-12-20-cn',
    accountSnapshot: userBox,
    cache: new MemoryLocalVerdictCache(),
    runStress: async ({ input }) => {
      if (input.planId.endsWith(':box')) {
        sawSubstitutedLevel100 = input.formation.slots[0].lv === 100 && input.formation.slots[0].tdLv === 3;
        return makeFakeStressReport({ simPassRate: 0.985, execSafePassRate: 0.985 });
      }
      return report;
    },
  });
  assert.equal(sawSubstitutedLevel100, true);
  assert.equal(boxVerdict.status, 'fits_my_box');
  assert.equal(boxVerdict.actualPassRate, 0.996);
  assert.equal(boxVerdict.boxPassRate, 0.985);

  // 2d. Exhaustive profile enforces strict 0 tolerance
  const exhaustiveReport = makeFakeStressReport({
    profile: 'exhaustive',
    simPassRate: 0.99,
    execSafePassRate: 0.99,
  });
  const exhaustiveMeta = buildVerificationMetaFromStress({
    stressReport: exhaustiveReport,
    config,
    chaldeaDataVersion: '2026-12-20-cn',
  });
  const exhaustiveMismatch = await verifyRemotePartyLocally({
    itemId: 'disc-exhaustive',
    config,
    verification: exhaustiveMeta,
    currentChaldeaDataVersion: '2026-12-20-cn',
    cache: new MemoryLocalVerdictCache(),
    runStress: async () =>
      makeFakeStressReport({ profile: 'exhaustive', simPassRate: 0.989, execSafePassRate: 0.989 }),
  });
  assert.equal(exhaustiveMismatch.status, 'mismatch');
  assert.ok(exhaustiveMismatch.mismatchReasons.includes('exact_pass_rate_mismatch'));
});

test('P4-6a: applyBoxSnapshotToFormation substitutes owned slots without overwriting support slot', () => {
  const config = makePartyConfig();
  const formation = (config.fgaa_chaldea as { formation: NonNullable<unknown> }).formation as any;
  const box = makeAccountSnapshot({
    ownedServants: [
      { svtId: 105600, np: 5, lv: 120, skills: [10, 9, 10] },
      { svtId: 504500, np: 1, lv: 90, skills: [10, 10, 10] },
    ],
  });
  const res = applyBoxSnapshotToFormation(formation, box);
  assert.equal(res.canSubstituteAll, true);
  assert.deepEqual(res.substitutedSlots, [0, 1]);
  assert.equal(res.formation.slots[0].lv, 120);
  assert.equal(res.formation.slots[0].tdLv, 5);
  assert.deepEqual(res.formation.slots[0].skillLvs, [10, 9, 10]);
  // Support slot (index 2) stays untouched
  assert.equal(res.formation.slots[2].tdLv, 1);
  assert.equal(res.formation.slots[2].ceLimitBreak, true);
});

// ============================================================================
// 3. Option A Publish Gate ("Mario-Maker Gate")
// ============================================================================

test('P4-6a Option A Publish Gate: blocks unverified/0%, unlocks verified >0% or explicit waiver', () => {
  const config = makePartyConfig();

  // 3a. No stress report & no waiver -> blocked
  const blockedNoRun = evaluatePublishVerificationGate({
    config,
    stressReport: null,
    chaldeaDataVersion: '2026-12-20-cn',
  });
  assert.equal(blockedNoRun.canPublish, false);
  assert.equal(blockedNoRun.mode, 'blocked');
  assert.equal(blockedNoRun.blockReason, 'not_verified');

  // 3b. Stress report with 0% passRate & no waiver -> blocked with pass_rate_zero
  const blockedZero = evaluatePublishVerificationGate({
    config,
    stressReport: makeFakeStressReport({ simPassRate: 0 }),
    chaldeaDataVersion: '2026-12-20-cn',
  });
  assert.equal(blockedZero.canPublish, false);
  assert.equal(blockedZero.mode, 'blocked');
  assert.equal(blockedZero.blockReason, 'pass_rate_zero');

  // 3c. Fresh stress report with passRate > 0 -> verified + lightweight proof + sanitized telemetry
  const verifiedGate = evaluatePublishVerificationGate({
    config,
    stressReport: makeFakeStressReport({ simPassRate: 0.996, execSafePassRate: 0.996 }),
    chaldeaDataVersion: '2026-12-20-cn',
    telemetrySummary: {
      runsCompleted: 142,
      actual3TRate: 0.993,
      medianDurationSec: 104,
      avgSupportRefreshes: 0.4,
      deviceClass: 'windows_emu',
      server: 'CN',
    },
  });
  assert.equal(verifiedGate.canPublish, true);
  assert.equal(verifiedGate.mode, 'verified');
  assert.ok(verifiedGate.verificationMeta?.simulationProof);
  assert.equal(verifiedGate.verificationMeta?.simulationProof?.passRate, 0.996);
  assert.equal(
    verifiedGate.verificationMeta?.simulationProof?.planFingerprint,
    computeUgcPlanFingerprint(config),
  );
  assert.equal(verifiedGate.verificationMeta?.telemetrySummary?.runsCompleted, 142);

  // 3d. Explicit unsupportedMechanicWaiver -> waived mode allowed
  const waivedGate = evaluatePublishVerificationGate({
    config,
    stressReport: null,
    chaldeaDataVersion: '2026-12-20-cn',
    unsupportedMechanicWaiver: true,
    waiverNote: '新从者特殊场地机制暂未接入模拟核',
  });
  assert.equal(waivedGate.canPublish, true);
  assert.equal(waivedGate.mode, 'waived');
  assert.equal(waivedGate.verificationMeta?.waiver?.reason, 'unsupported_mechanic');
  assert.equal(getInitialVerificationStatus(waivedGate.verificationMeta), 'waived_unverified');
});

// ============================================================================
// 4. Local Plaza Smart Ranker (0 Network Upload + Box Fit + Stability + Liquidity)
// ============================================================================

test('P4-6a: local plaza smart ranker prioritizes 0-missing >=98% verified, uses liquidity, makes ZERO network calls', () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('NETWORK_FORBIDDEN_IN_LOCAL_RANKER');
  }) as typeof fetch;

  try {
    const userBox = makeAccountSnapshot({
      ownedServants: [
        { svtId: 105600, np: 2, lv: 90 },
        { svtId: 504500, np: 1, lv: 90 },
        { svtId: 704000, np: 2, lv: 90 },
      ],
      ownedCeIds: [940010, 940500],
    });

    const liquidity = makeLiquidityProfile({
      server: 'CN',
      profileId: 'user-box-1',
      drawsPerServant: [
        { servantId: 504500, hitsOutOf20: 18 }, // 90% abundant support
        { servantId: 305500, hitsOutOf20: 2 }, // 10% scarce support
      ],
    });

    const makeSummary = (params: {
      id: string;
      title: string;
      servantIds: number[];
      ceIds?: number[];
      verification?: UgcVerificationMeta | null;
    }): UgcDiscussionSummary => ({
      id: params.id,
      number: 1,
      title: params.title,
      url: `https://github.com/Heptagon196/FGAA/discussions/${params.id}`,
      authorLogin: 'tester',
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
      categoryName: '配队',
      isMine: false,
      commentCount: 0,
      itemType: 'party',
      region: 'cn',
      tags: ['90++'],
      isRepoReference: false,
      meta: extractOnlinePartyMeta(makePartyConfig(), {
        id: params.id,
        displayName: params.title,
        servantIds: params.servantIds,
        craftEssenceIds: params.ceIds ?? [940010],
        verification: params.verification ?? undefined,
      }),
    });

    const makeProofMeta = (passRate: number, medianDurationSec: number, usesCritLuck = false) =>
      buildVerificationMetaFromStress({
        stressReport: makeFakeStressReport({ simPassRate: passRate, execSafePassRate: passRate }),
        config: makePartyConfig(),
        chaldeaDataVersion: '2026-12-20-cn',
        assumedRequirements: { usesCritLuck },
        telemetrySummary: {
          runsCompleted: 80,
          actual3TRate: passRate,
          medianDurationSec,
          avgSupportRefreshes: 0.3,
          deviceClass: 'windows_emu',
          server: 'CN',
        },
      });

    const items: UgcDiscussionSummary[] = [
      // Missing 2 core servants
      makeSummary({
        id: 'missing-core',
        title: '缺核心队',
        servantIds: [999001, 999002, 504500],
        verification: makeProofMeta(1.0, 90),
      }),
      // Tampered mismatch (even though 0 missing!)
      makeSummary({
        id: 'tampered-fraud',
        title: '造假队',
        servantIds: [105600, 504500],
        verification: makeProofMeta(1.0, 85),
      }),
      // Waived unverified (0 missing)
      makeSummary({
        id: 'waived-ready',
        title: '豁免未核验队',
        servantIds: [105600, 504500],
        verification: buildWaivedVerificationMeta({ chaldeaDataVersion: '2026-12-20-cn' }),
      }),
      // Ready 0-missing, 99% verified, slower duration (115s)
      makeSummary({
        id: 'ready-slower',
        title: '0缺项较慢队',
        servantIds: [105600, 504500],
        verification: makeProofMeta(0.99, 115),
      }),
      // Ready 0-missing, 99% verified, faster duration (95s) + abundant support (504500)
      makeSummary({
        id: 'ready-fast-abundant',
        title: '0缺项极速队',
        servantIds: [704000, 504500],
        verification: makeProofMeta(0.99, 95),
      }),
      // Support-coverable (1 missing scarce servant 305500)
      makeSummary({
        id: 'support-scarce',
        title: '借稀有助战队',
        servantIds: [105600, 305500],
        verification: makeProofMeta(0.98, 95),
      }),
    ];

    const localVerdicts: Record<string, LocalVerificationVerdict> = {
      'ready-fast-abundant': {
        status: 'fits_my_box',
        verifiedAt: '2026-12-26T00:00:00Z',
        claimedPassRate: 0.99,
        actualPassRate: 0.99,
        boxPassRate: 0.99,
        mismatchReasons: [],
        cachedKey: 'k1',
      },
      'ready-slower': {
        status: 'verified',
        verifiedAt: '2026-12-26T00:00:00Z',
        claimedPassRate: 0.99,
        actualPassRate: 0.99,
        mismatchReasons: [],
        cachedKey: 'k2',
      },
      'tampered-fraud': {
        status: 'mismatch',
        verifiedAt: '2026-12-26T00:00:00Z',
        claimedPassRate: 1.0,
        actualPassRate: 0.62,
        mismatchReasons: ['pass_rate_below_claim'],
        cachedKey: 'k3',
      },
    };

    const ranked = rankPlazaDiscussions(items, {
      sortMode: 'box_smart',
      accountSnapshot: userBox,
      liquidityProfile: liquidity,
      localVerdicts,
      server: 'CN',
      profileId: 'user-box-1',
    });

    assert.equal(fetchCalled, false, 'Local plaza ranker MUST NEVER issue any network call');
    assert.deepEqual(
      ranked.map((r) => r.item.id),
      [
        'ready-fast-abundant',
        'ready-slower',
        'waived-ready',
        'support-scarce',
        'missing-core',
        'tampered-fraud',
      ],
    );

    // Check Box-fit tiers & liquidity metrics populated accurately
    assert.equal(ranked[0].boxFit.tier, 'ready');
    assert.equal(ranked[0].boxFit.missingCount, 0);
    assert.ok((ranked[0].supportHitRate ?? 0) > 0.8);

    const scarceEntry = ranked.find((r) => r.item.id === 'support-scarce')!;
    assert.equal(scarceEntry.boxFit.tier, 'buildable_or_support');
    assert.equal(scarceEntry.boxFit.supportCoverable, true);
    assert.ok((scarceEntry.supportHitRate ?? 1) < 0.25);

    // Filters: minPassRate95 + excludeMismatch + hideWaivedUnverified
    const filtered = rankPlazaDiscussions(items, {
      sortMode: 'box_smart',
      filters: {
        minPassRate95: true,
        excludeMismatch: true,
        hideWaivedUnverified: true,
      },
      accountSnapshot: userBox,
      liquidityProfile: liquidity,
      localVerdicts,
      server: 'CN',
      profileId: 'user-box-1',
    });
    assert.deepEqual(
      filtered.map((r) => r.item.id),
      ['ready-fast-abundant', 'ready-slower', 'support-scarce', 'missing-core'],
    );

    // Collection preview item ranking works identically
    const previewItems: GitHubRepoCollectionPreviewItem[] = [
      {
        path: 'entries/missing.fga',
        title: '缺从者',
        tags: [],
        servantIds: [999001, 999002],
        verification: makeProofMeta(0.99, 95),
      },
      {
        path: 'entries/ready.fga',
        title: '直接可用',
        tags: [],
        servantIds: [105600, 504500],
        verification: makeProofMeta(0.99, 100),
      },
    ];
    const rankedPreviews = rankCollectionPreviewItems(previewItems, {
      sortMode: 'box_smart',
      accountSnapshot: userBox,
    });
    assert.equal(rankedPreviews[0].item.path, 'entries/ready.fga');
    assert.equal(rankedPreviews[0].boxFit.tier, 'ready');
    assert.equal(computePartyBoxFit({ servantIds: [105600, 504500] }, null).tier, 'unknown');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ============================================================================
// 5. Strict Privacy Sanitization for Verification Meta
// ============================================================================

test('P4-6a: sanitizeVerificationMeta strips runId, profileId, friendName, timestamps, and local paths', () => {
  const dirty = {
    schemaVersion: 1,
    chaldeaDataVersion: '2026-12-20-cn',
    capabilityVersion: 'fgaa-cond-v1',
    runId: 'secret-run-id-123',
    profileId: 'user-private-profile-999',
    friendName: 'MyBestFriend_UID_123456',
    timestamp: '2026-12-26T12:00:00Z',
    simulationProof: {
      profile: 'standard_0.9',
      sampleCount: 1000,
      passRate: 1.25, // should clamp to 1
      execSafePassRate: -0.2, // should clamp to 0
      assumedRequirements: {
        classBoardMin: { Saber: 1200, '../evil': 999 },
        grandBoardMin: 500,
        usesCritLuck: false,
        requiresOrderChange: true,
        friendName: 'leak',
      },
      planFingerprint: `sha256:${'a'.repeat(64)}`,
      proofDigest: `sha256:${'b'.repeat(64)}`,
      localPath: 'C:\\Users\\alice\\fgaa\\secret.json',
    },
    waiver: {
      reason: 'unsupported_mechanic',
      note: 'Log at C:\\Users\\alice\\Desktop\\debug.txt with github_pat_1234567890abcdef1234',
    },
    telemetrySummary: {
      runsCompleted: 142,
      actual3TRate: 0.993,
      medianDurationSec: 104.2,
      avgSupportRefreshes: 0.4,
      deviceClass: 'windows_emu',
      server: 'cn',
      runId: 'run-999',
      profileId: 'prof-999',
      startedAt: 1700000000000,
      friendNames: ['Alice'],
      localPath: '/Users/alice/runs.jsonl',
    },
  };

  const clean = sanitizeVerificationMeta(dirty);
  assert.ok(clean);
  const serialized = JSON.stringify(clean);

  assert.equal(serialized.includes('runId'), false);
  assert.equal(serialized.includes('profileId'), false);
  assert.equal(serialized.includes('friendName'), false);
  assert.equal(serialized.includes('startedAt'), false);
  assert.equal(serialized.includes('C:\\\\Users'), false);
  assert.equal(serialized.includes('/Users/alice'), false);
  assert.equal(serialized.includes('github_pat_'), false);
  assert.equal(serialized.includes('../evil'), false);

  assert.equal(clean.simulationProof?.passRate, 1);
  assert.equal(clean.simulationProof?.execSafePassRate, 0);
  assert.deepEqual(clean.simulationProof?.assumedRequirements.classBoardMin, { saber: 1200 });
  assert.deepEqual(Object.keys(clean.telemetrySummary ?? {}).sort(), [
    'actual3TRate',
    'avgSupportRefreshes',
    'deviceClass',
    'medianDurationSec',
    'runsCompleted',
    'server',
  ]);
  assert.equal(clean.telemetrySummary?.server, 'CN');
});
