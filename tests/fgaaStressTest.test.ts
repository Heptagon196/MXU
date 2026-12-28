import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMedusaSaberConditionalPlan,
  buildMedusaSaberFormation,
  buildMedusaSaberPartyEditorConfig,
  MEDUSA_SABER_DECK,
} from '../src/fgaa/medusaFixture.ts';
import { emptyFormation } from '../src/fgaa/formation.ts';
import type { ConditionalBattlePlan } from '../src/fgaa/conditionalBattle.ts';
import {
  LaplaceWorkerClient,
  type WorkerLike,
} from '../src/fgaa/laplace/laplaceWorkerClient.ts';
import type {
  BattleInputBundle,
  BattleSnapshot,
  BattleStepAction,
  WorkerV2Request,
} from '../src/fgaa/laplace/types.ts';
import { InMemoryTransactionalPersistence } from '../src/fgaa/ai/aiPersistence.ts';
import { LongTaskCenter } from '../src/fgaa/ai/longTaskCenter.ts';
import {
  evaluatePlanCapabilityStatus,
  lookupRuntimeCapability,
  RUNTIME_CAPABILITY_MANIFEST,
} from '../src/fgaa/stress/capabilities.ts';
import {
  computeFingerprintFromPlanInput,
  InMemoryStressReportAdapter,
  isStressReportStale,
  StressReportStore,
} from '../src/fgaa/stress/reportStore.ts';
import {
  computeOwnerBucketKey,
  generateStressScenarios,
} from '../src/fgaa/stress/sampler.ts';
import {
  BatchStressRunner,
  runStressTest,
} from '../src/fgaa/stress/runner.ts';
import type { StressPlanInput } from '../src/fgaa/stress/types.ts';

// ============================================================================
// Mock Laplace Worker Harness (Real 0.90 vs 1.00 Wave Damage Semantics)
// ============================================================================

function makeMockBundle(dataVersion = 20261226): BattleInputBundle {
  return {
    inputFingerprint: 'b'.repeat(64),
    dataVersion,
    region: 'cn',
    questPhase: { id: 94000001, phase: 3, name: '90++ W2 Shortfall Test Quest' },
    servants: {
      '105400': { id: 105400, cards: [3, 1, 1, 2, 2] },
      '100600': { id: 100600, cards: [3, 1, 1, 2, 2] },
      '103600': { id: 103600, cards: [3, 1, 1, 2, 2] },
      '105600': { id: 105600, cards: [3, 3, 3, 1, 2] },
    },
    craftEssences: {},
    commandCodes: {},
    mysticCodes: {},
    baseSkills: {},
    baseTds: {},
    baseFunctions: {},
    classBoards: {},
    grandGraphs: {},
    mappingData: {},
    constData: {},
    missingResources: [],
  };
}

/**
 * Deterministic mock Laplace Worker for Acceptance Case 2:
 * - Wave 1 (HP 60,000): NP deals round(80,000 * roll/1000) -> 72,000 at 0.90 (clears W1)
 * - Wave 2 (HP 100,000): NP deals round(108,889 * roll/1000) -> 98,000 at 0.90 (leaves EXACTLY 2,000 HP!),
 *   and 108,889 at 1.00 (clears W2!)
 * - Wave 3 (HP 90,000): NP deals round(120,000 * roll/1000) -> 108,000 at 0.90 (clears W3 -> won!)
 */
function createWave2ShortfallLaplaceClient(): LaplaceWorkerClient {
  interface MockSession {
    wave: number;
    turn: number;
    random: number;
    enemyHp: number;
    won: boolean;
    finished: boolean;
    failed: boolean;
    allyNp: [number, number, number];
  }

  const sessions = new Map<string, MockSession>();
  let nextId = 1;

  const waveHp = (wave: number) => (wave === 1 ? 60_000 : wave === 2 ? 100_000 : 90_000);
  const waveBaseNpDamage = (wave: number) => (wave === 1 ? 80_000 : wave === 2 ? 108_889 : 120_000);

  const makeSnapshot = (id: string, s: MockSession): BattleSnapshot => ({
    sessionId: id,
    snapshotId: 'b'.repeat(64),
    dataVersion: 20261226,
    questId: 94000001,
    questName: '90++ W2 Shortfall Quest',
    phase: 3,
    wave: s.wave,
    totalWaves: 3,
    turn: s.turn,
    enemyRemaining: s.won ? 0 : 1 + (3 - s.wave),
    enemyCounts: [1, 1, 1],
    stars: 10,
    commandSpells: 3,
    finished: s.finished,
    won: s.won,
    failed: s.failed,
    fieldTraits: [],
    fieldBuffs: [],
    enemies: [
      s.won
        ? null
        : {
            slot: 0,
            svtId: 990000 + s.wave,
            name: `Wave ${s.wave} Boss`,
            classId: 1,
            lv: 90,
            hp: s.enemyHp,
            maxHp: waveHp(s.wave),
            hpBars: 1,
            currentBar: 1,
            charge: 0,
            maxCharge: 4,
            traits: [],
            buffs: [],
            targeted: true,
            alive: s.enemyHp > 0,
          },
      null,
      null,
    ],
    frontline: [0, 1, 2].map((slot) => ({
      instanceId: `slot-${slot + 1}`,
      slot,
      svtId: slot === 0 ? 105400 : slot === 1 ? 100600 : 103600,
      name: `Ally ${slot + 1}`,
      classId: 1,
      lv: 90,
      hp: 12000,
      maxHp: 12000,
      np: s.allyNp[slot],
      skills: [0, 1, 2].map((sk) => ({
        id: sk + 1,
        name: `S${sk + 1}`,
        cd: 0,
        available: true,
      })),
      npInfo: {
        cardType: 2,
        available: s.allyNp[slot] >= 9901,
      },
      buffs: [],
      targeted: slot === 0,
      isSupport: false,
    })),
    backline: [null, null, null],
    mysticCode: {
      id: 1,
      name: 'Combat Uniform',
      skills: [
        { id: 1, name: 'ATK Up', cd: 0, available: true },
        { id: 2, name: 'Stun', cd: 0, available: true },
        { id: 3, name: 'Order Change', cd: 0, available: true, isOrderChange: true },
      ],
    },
    cards: [0, 1, 2].flatMap((actor) =>
      [0, 1, 2, 3, 4].map((cardIndex) => ({
        actor,
        cardIndex,
        cardType: cardIndex < 1 ? 3 : cardIndex < 3 ? 1 : 2,
        available: true,
      })),
    ),
    recorder: [],
    uploadEligible: true,
    ineligibleReasons: [],
  });

  const worker: WorkerLike = {
    postMessage(rawMsg: unknown) {
      const req = rawMsg as WorkerV2Request;
      const emit = (payload: unknown) => {
        for (const fn of listeners) fn({ data: payload } as MessageEvent);
      };
      if (req.op === 'initKernel') {
        emit({ id: req.id, ok: true, result: { ready: true, kernelVersion: 'mock-2.0', dataVersion: '20261226' } });
        return;
      }
      if (req.op === 'createSession') {
        const env = (req.payload.environment ?? {}) as { random?: number };
        const id = `mock-sess-${nextId++}`;
        const s: MockSession = {
          wave: 1,
          turn: 1,
          random: typeof env.random === 'number' ? env.random : 900,
          enemyHp: waveHp(1),
          won: false,
          finished: false,
          failed: false,
          allyNp: [10000, 10000, 10000],
        };
        sessions.set(id, s);
        emit({ id: req.id, ok: true, result: { sessionId: id, snapshot: makeSnapshot(id, s), issues: [], assumptions: [] } });
        return;
      }
      if (req.op === 'step') {
        const id = String(req.payload.sessionId);
        const s = sessions.get(id);
        if (!s) {
          emit({ id: req.id, ok: false, error: { code: 'session_not_found', message: 'no session' } });
          return;
        }
        const action = req.payload.action as BattleStepAction;
        if (action.kind === 'setEnv' && typeof action.random === 'number') {
          s.random = action.random;
        } else if (action.kind === 'attack') {
          const hasNp = action.cards.some((c) => c.card === 'np');
          // Compute exact NP damage scaled by roll:
          // W2 at random=900: floor(108889 * 900 / 1000) = 98,000 -> leaves EXACTLY 2,000 HP!
          // W2 at random=1000: floor(108889 * 1000 / 1000) = 108,889 -> clears W2!
          const dmg = hasNp
            ? Math.floor((waveBaseNpDamage(s.wave) * s.random) / 1000)
            : 15_000;
          s.enemyHp = Math.max(0, s.enemyHp - dmg);
          if (s.enemyHp <= 0) {
            if (s.wave >= 3) {
              s.won = true;
              s.finished = true;
            } else {
              s.wave += 1;
              s.turn += 1;
              s.enemyHp = waveHp(s.wave);
              s.allyNp = [10000, 10000, 10000];
            }
          } else {
            s.turn += 1;
          }
        }
        emit({ id: req.id, ok: true, result: { snapshot: makeSnapshot(id, s), traceLength: s.turn } });
        return;
      }
      if (req.op === 'disposeSession') {
        sessions.delete(String(req.payload.sessionId));
        emit({ id: req.id, ok: true, result: { disposed: true } });
        return;
      }
      emit({ id: req.id, ok: false, error: { code: 'unsupported', message: req.op } });
    },
    terminate() {},
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') listeners.delete(listener);
    },
  };
  const listeners = new Set<(event: MessageEvent | ErrorEvent) => void>();

  return new LaplaceWorkerClient({ workerFactory: () => worker });
}

// ============================================================================
// Acceptance Case 1: Medusa Saber Exact C(15, 5) = 3,003 Enumeration
// ============================================================================

test('P4-1a Acceptance #1: Medusa Saber exhaustive 3003 enumeration matches theoretical 1701/1001/301 and 645/1770/588 with ZERO error', async () => {
  const formation = buildMedusaSaberFormation();
  const partyEditor = buildMedusaSaberPartyEditorConfig();
  const conditionalPlan = buildMedusaSaberConditionalPlan();

  const report = await runStressTest({
    input: {
      planId: 'medusa-grand-saber-3003',
      formation,
      partyEditor,
      conditionalPlan,
      servantDecks: {
        'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'],
        'slot-2': ['quick', 'arts', 'arts', 'buster', 'buster'],
        'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'],
        'slot-4': MEDUSA_SABER_DECK,
      },
      npUsableOverride: { 'slot-4': true },
      chaldeaDataVersion: '20261226',
      accountSnapshotVersion: 'snap-v1',
    },
    config: {
      profile: 'exhaustive',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      targetTurnLimit: 1,
      seed: 'medusa-3003',
    },
  });

  assert.equal(report.totalScenarios, 3003);
  assert.equal(report.simPassRate, 1);
  assert.equal(report.execSafePassRate, 1);
  assert.equal(report.failureClusters.length, 0);
  assert.equal(report.capabilitySummary.tier, 'P0');
  assert.equal(report.capabilitySummary.liveExecutable, true);

  const countFor = (nodeId: string, branchId: string) =>
    report.branchStats?.find((s) => s.branchNodeId === nodeId && s.branchId === branchId)?.count ?? -1;

  // Exact branch distribution from docs/phase3-conditional-battle.md & docs/phase4/battle-compiler-and-montecarlo.md
  assert.equal(countFor('medusa-hand-branch', 'branch-1-nero'), 1701);
  assert.equal(countFor('medusa-hand-branch', 'branch-2-yamanami'), 1001);
  assert.equal(countFor('medusa-hand-branch', 'branch-3-lanling'), 301);

  // Exact post-swap card color bucket totals: 2 non-quick (588) / 1 non-quick (1770) / 0 non-quick (645)
  assert.equal(countFor('medusa-pick-cards', 'two-non-quick'), 588);
  assert.equal(countFor('medusa-pick-cards', 'one-non-quick'), 1770);
  assert.equal(countFor('medusa-pick-cards', 'zero-non-quick'), 645);
});

// ============================================================================
// Acceptance Case 2: W2 0.90 RNG 2,000 HP Shortfall vs 1.00 RNG Pass
// ============================================================================

test('P4-1a Acceptance #2: Fast profile catches W2 0.90 2,000 HP shortfall with reproducible minimalSeed, while 1.00 roll passes', async () => {
  const formation = emptyFormation();
  formation.slots[0].svtId = 105400;
  formation.slots[1].svtId = 100600;
  formation.slots[2].svtId = 103600;

  const client = createWave2ShortfallLaplaceClient();
  const bundle = makeMockBundle(20261226);

  const baseInput: StressPlanInput = {
    planId: 'w2-shortfall-linear',
    formation,
    skillCommand: '4,#,4,#,4',
    bundle,
    chaldeaDataVersion: 20261226,
    accountSnapshotVersion: 'v1',
  };

  // 1) Fixed 0.90 RNG -> must catch W2 2,000 HP damage shortfall
  const report090 = await runStressTest({
    input: baseInput,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      targetTurnLimit: 3,
      seed: 'w2-shortfall-seed',
    },
    client,
  });

  assert.equal(report090.simPassRate, 0);
  assert.equal(report090.execSafePassRate, 0);
  assert.ok(report090.totalScenarios >= 256);
  // Memoization must collapse duplicate action sequences to far fewer real kernel executions!
  assert.ok(
    report090.uniqueKernelExecutions < report090.totalScenarios,
    `expected memoized kernel executions (${report090.uniqueKernelExecutions}) < totalScenarios (${report090.totalScenarios})`,
  );

  const dmgCluster = report090.failureClusters.find((c) => c.category === 'damage_shortfall');
  assert.ok(dmgCluster, 'Expected damage_shortfall cluster');
  assert.equal(dmgCluster.wave, 2);
  assert.equal(dmgCluster.worstDeficit.metric, 'hp');
  assert.equal(dmgCluster.worstDeficit.value, 2000);
  assert.equal(dmgCluster.minimalSeed.rngMode, 'min_0.9');
  assert.ok(dmgCluster.minimalSeed.handsByTurn.length >= 2);

  // Replay the minimalSeed counterexample directly on the kernel to verify exact 2,000 HP reproduction
  const replayReport = await runStressTest({
    input: baseInput,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      targetTurnLimit: 3,
    },
    scenarios: [
      {
        scenarioId: 'replay-counterexample',
        weight: 1,
        rngMode: 'min_0.9',
        randomRoll: dmgCluster.minimalSeed.randomRoll ?? 900,
        seedHash: dmgCluster.minimalSeed.seedHash,
        handsByTurn: dmgCluster.minimalSeed.handsByTurn,
      },
    ],
    client,
  });
  assert.equal(replayReport.simPassRate, 0);
  assert.equal(replayReport.failureClusters[0]?.wave, 2);
  assert.equal(replayReport.failureClusters[0]?.worstDeficit.value, 2000);

  // 2) W2 at 1.00 RNG (wave_custom {1:900, 2:1000, 3:900}) -> passes 100%!
  const report100 = await runStressTest({
    input: baseInput,
    config: {
      profile: 'fast',
      rngMode: 'wave_custom',
      customWaveRandoms: { 1: 900, 2: 1000, 3: 900 },
      critPolicy: 'guaranteed_only',
      targetTurnLimit: 3,
      seed: 'w2-shortfall-seed',
    },
    client,
  });
  assert.equal(report100.simPassRate, 1);
  assert.equal(report100.execSafePassRate, 1);
  assert.equal(report100.failureClusters.length, 0);
});

// ============================================================================
// Standard Stratified Sampling Coverage Check
// ============================================================================

test('Standard profile stratifies across all 21 (c0, c1, c2) frontline owner-count buckets with exact unit weight sum', () => {
  const formation = buildMedusaSaberFormation();
  const scenarios = generateStressScenarios({
    formation,
    config: {
      profile: 'standard',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 1000,
      seed: 'stratified-check',
    },
  });

  assert.equal(scenarios.length, 1000);
  const buckets = new Set(scenarios.map((s) => computeOwnerBucketKey(s.handsByTurn[0])));
  assert.equal(buckets.size, 21, 'All 21 ordered (c0, c1, c2) buckets must be covered');

  const weightSum = scenarios.reduce((acc, s) => acc + s.weight, 0);
  assert.ok(Math.abs(weightSum - 1) < 1e-9, `Stratified weights must sum to 1, got ${weightSum}`);
});

// ============================================================================
// Acceptance Case 3: LongTaskCenter 60% Interruption + Checkpoint Resume
// ============================================================================

test('P4-1a Acceptance #3: Interrupting at 60% and resuming via LongTaskCenter produces field-by-field identical StressReport', async () => {
  const formation = buildMedusaSaberFormation();
  const partyEditor = buildMedusaSaberPartyEditorConfig();
  // Create a conditional plan that fails specifically when slot-1 has >= 3 cards (so clusters are non-empty!)
  const planWithPartialFailures: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1-partial',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'pick-slot2-heavy',
            type: 'pickCards',
            rules: [
              {
                id: 'need-two-slot2-or-slot3',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'usable',
                  member: { kind: 'instance', instanceId: 'slot-1' },
                  op: 'lte',
                  value: 2,
                },
                pick: {
                  slots: [{ kind: 'auto' }, { kind: 'auto' }, { kind: 'auto' }],
                },
              },
            ],
            defaultPick: {
              kind: 'pause',
              reason: 'too_many_slot1_cards',
            },
          },
        ],
      },
    ],
  };

  const scope = { profileId: 'prof-resume', region: 'CN' as const };
  const input: StressPlanInput = {
    planId: 'checkpoint-resume-plan',
    formation,
    partyEditor,
    conditionalPlan: planWithPartialFailures,
    chaldeaDataVersion: '20261226',
    accountSnapshotVersion: 'v1',
    profileScope: scope,
  };
  const config = {
    profile: 'standard' as const,
    rngMode: 'min_0.9' as const,
    critPolicy: 'guaranteed_only' as const,
    sampleCount: 500,
    chunkSize: 50,
    seed: 'resume-determinism-seed',
    allowLongTask: true,
  };

  // 1) Uninterrupted baseline run
  const baseline = await runStressTest({ input, config });
  assert.equal(baseline.totalScenarios, 500);
  assert.ok(baseline.simPassRate > 0 && baseline.simPassRate < 1, 'Expected mixed pass/fail distribution');
  assert.ok(baseline.failureClusters.length > 0);

  // 2) Interrupted run: pause at 60% (6 chunks * 50 = 300 / 500 scenarios, chunkIndex 5)
  const persistence = new InMemoryTransactionalPersistence();
  const ltcBeforeRestart = new LongTaskCenter({ persistence });
  const runner1 = new BatchStressRunner();
  const pausedOutcome = await runner1.runWithStatus({
    input,
    config,
    longTaskCenter: ltcBeforeRestart,
    stopAfterChunkIndex: 5,
  });

  assert.equal(pausedOutcome.status, 'paused');
  assert.equal(pausedOutcome.checkpoint.completedCount, 300);
  assert.ok(pausedOutcome.longTaskId);
  const pausedTaskId = pausedOutcome.longTaskId!;
  await ltcBeforeRestart.flushPersistence();

  // 3) Simulate full app restart: brand new LongTaskCenter hydrated from persistence + brand new BatchStressRunner
  const ltcAfterRestart = new LongTaskCenter({ persistence });
  await ltcAfterRestart.hydrateFromPersistence(scope);
  const hydratedTask = ltcAfterRestart.getTask(pausedTaskId);
  assert.ok(hydratedTask, 'Task must survive restart via persistence');
  assert.equal(hydratedTask.status, 'paused');
  assert.equal(hydratedTask.completed, 300);

  const runner2 = new BatchStressRunner();
  const resumedOutcome = await runner2.runWithStatus({
    input,
    config,
    longTaskCenter: ltcAfterRestart,
    longTaskId: pausedTaskId,
  });

  assert.equal(resumedOutcome.status, 'completed');
  const resumed = resumedOutcome.report;

  // Verify field-by-field identical statistical & cluster results!
  assert.equal(resumed.totalScenarios, baseline.totalScenarios);
  assert.equal(resumed.simPassRate, baseline.simPassRate);
  assert.equal(resumed.execSafePassRate, baseline.execSafePassRate);
  assert.equal(resumed.worstTurns, baseline.worstTurns);
  assert.equal(resumed.avgTurns, baseline.avgTurns);
  assert.deepEqual(resumed.wavePassRates, baseline.wavePassRates);
  assert.deepEqual(resumed.turnDistribution, baseline.turnDistribution);
  assert.deepEqual(resumed.failureClusters, baseline.failureClusters);
  assert.deepEqual(resumed.branchStats, baseline.branchStats);
  assert.equal(ltcAfterRestart.getTask(pausedTaskId)?.status, 'completed');
});

// ============================================================================
// Acceptance Case 4: Fingerprint Staleness & StressReportStore Persistence
// ============================================================================

test('P4-1a Acceptance #4: Changing Chaldea data version or servant skill level immediately invalidates cached StressReport', async () => {
  const formation = buildMedusaSaberFormation();
  formation.slots[0].skills = [10, 10, 10];
  const conditionalPlan = buildMedusaSaberConditionalPlan();

  const input: StressPlanInput = {
    planId: 'staleness-check-plan',
    formation,
    conditionalPlan,
    chaldeaDataVersion: '20261226',
    accountSnapshotVersion: 'acct-v1',
  };

  const report = await runStressTest({
    input,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 32,
      seed: 'stale-seed',
    },
  });

  const store = new StressReportStore(new InMemoryStressReportAdapter());
  await store.saveReport(report);

  const sameFp = computeFingerprintFromPlanInput(input, 'fast');
  assert.equal(isStressReportStale(report, sameFp), false);
  const freshLoaded = await store.loadFreshReport(input.planId, sameFp);
  assert.equal(freshLoaded.stale, false);
  assert.equal(freshLoaded.report?.fingerprint.fingerprint, sameFp.fingerprint);

  // 1) Chaldea data version changes -> immediately stale
  const updatedDataFp = computeFingerprintFromPlanInput(
    { ...input, chaldeaDataVersion: '20261227' },
    'fast',
  );
  assert.equal(isStressReportStale(report, updatedDataFp), true);
  const staleDataLoaded = await store.loadFreshReport(input.planId, updatedDataFp);
  assert.equal(staleDataLoaded.stale, true);

  // 2) Servant skill level changes -> immediately stale
  const modifiedFormation = structuredClone(formation);
  modifiedFormation.slots[0].skills = [9, 10, 10];
  const updatedSkillFp = computeFingerprintFromPlanInput(
    { ...input, formation: modifiedFormation },
    'fast',
  );
  assert.equal(isStressReportStale(report, updatedSkillFp), true);

  // 3) Account/class-board snapshot version changes -> immediately stale
  const updatedAccountFp = computeFingerprintFromPlanInput(
    { ...input, accountSnapshotVersion: 'acct-v2' },
    'fast',
  );
  assert.equal(isStressReportStale(report, updatedAccountFp), true);
});

// ============================================================================
// Acceptance Case 5: Runtime Capability Manifest Alignment (Kotlin Parity)
// ============================================================================

test('P4-1a Acceptance #5: RuntimeCapabilityManifest aligns with Kotlin (critCards P1 live=true, P2 marks execSafe=false)', async () => {
  assert.equal(RUNTIME_CAPABILITY_MANIFEST.version, 'fgaa-cond-v1');
  const allEntries = Object.values(RUNTIME_CAPABILITY_MANIFEST.conditions);
  assert.equal(allEntries.length, 47);
  assert.equal(RUNTIME_CAPABILITY_MANIFEST.defaultLiveCapabilities.length, 38);

  const critCards = lookupRuntimeCapability('command_cards.critCards');
  assert.ok(critCards);
  assert.equal(critCards.priority, 'P1');
  assert.equal(critCards.liveSupported, true);

  const enemyHp = lookupRuntimeCapability('enemy_resource.hp');
  assert.ok(enemyHp);
  assert.equal(enemyHp.priority, 'P2');
  assert.equal(enemyHp.liveSupported, false);

  const formation = buildMedusaSaberFormation();

  // Plan using P2 enemy_resource.hp -> simulation passes, but execSafePassRate MUST be 0!
  const p2Plan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1-p2',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'p2-branch',
            type: 'branch',
            branches: [
              { id: 'b-high-hp', actions: [{ id: 'p1', type: 'pickCards', defaultPick: { kind: 'standard_auto' } }] },
              { id: 'b-fallback', actions: [{ id: 'p2', type: 'pickCards', defaultPick: { kind: 'standard_auto' } }] },
            ],
            routes: [
              {
                id: 'r-enemy-hp',
                when: {
                  kind: 'atomic',
                  subject: 'enemy_resource',
                  attribute: 'hp',
                  op: 'gt',
                  value: 50000,
                },
                targetBranchId: 'b-high-hp',
              },
            ],
            defaultBranchId: 'b-fallback',
            onUnknown: {
              policy: 'fallback',
              actions: [{ id: 'p-unk', type: 'pickCards', defaultPick: { kind: 'standard_auto' } }],
            },
          },
        ],
      },
    ],
  };

  const p2Status = evaluatePlanCapabilityStatus(p2Plan);
  assert.equal(p2Status.tier, 'sim_only');
  assert.equal(p2Status.liveExecutable, false);
  assert.ok(p2Status.unsupportedConditions.some((c) => c.key === 'enemy_resource.hp'));

  const p2Report = await runStressTest({
    input: {
      planId: 'p2-sim-only-plan',
      formation,
      conditionalPlan: p2Plan,
      chaldeaDataVersion: '20261226',
    },
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      seed: 'p2-seed',
    },
  });
  assert.equal(p2Report.simPassRate, 1);
  assert.equal(p2Report.execSafePassRate, 0);
  assert.equal(p2Report.capabilitySummary.tier, 'sim_only');

  // Plan using P1 live-supported command_cards.critCards -> execSafe=1 normally, execSafe=0 under p0Only
  const p1CritPlan: ConditionalBattlePlan = {
    version: 1,
    turns: [
      {
        id: 't1-p1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'p1-branch',
            type: 'branch',
            branches: [
              { id: 'b-crit', actions: [{ id: 'pc1', type: 'pickCards', defaultPick: { kind: 'standard_auto' } }] },
              { id: 'b-def', actions: [{ id: 'pc2', type: 'pickCards', defaultPick: { kind: 'standard_auto' } }] },
            ],
            routes: [
              {
                id: 'r-crit',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'critCards',
                  minCritRate: 80,
                  op: 'gte',
                  value: 1,
                },
                targetBranchId: 'b-crit',
              },
            ],
            defaultBranchId: 'b-def',
            onUnknown: {
              policy: 'fallback',
              actions: [{ id: 'pc-u', type: 'pickCards', defaultPick: { kind: 'standard_auto' } }],
            },
          },
        ],
      },
    ],
  };

  const p1Status = evaluatePlanCapabilityStatus(p1CritPlan);
  assert.equal(p1Status.tier, 'P1');
  assert.equal(p1Status.liveExecutable, true);

  const p1Normal = await runStressTest({
    input: { planId: 'p1-crit-plan', formation, conditionalPlan: p1CritPlan },
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      starsByTurn: { 1: 50 },
      p0Only: false,
    },
  });
  assert.equal(p1Normal.simPassRate, 1);
  assert.equal(p1Normal.execSafePassRate, 1);

  const p1StrictP0 = await runStressTest({
    input: { planId: 'p1-crit-plan', formation, conditionalPlan: p1CritPlan },
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      starsByTurn: { 1: 50 },
      p0Only: true,
    },
  });
  assert.equal(p1StrictP0.simPassRate, 1);
  assert.equal(p1StrictP0.execSafePassRate, 0);
});
