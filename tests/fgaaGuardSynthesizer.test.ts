import test from 'node:test';
import assert from 'node:assert/strict';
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
import { ArtifactStore } from '../src/fgaa/ai/artifactStore.ts';
import { HostToolRegistry } from '../src/fgaa/ai/toolRegistry.ts';
import {
  registerVerifyBattleTools,
  type BattleDraftData,
} from '../src/fgaa/ai/verifyBattleTools.ts';
import { runStressTest } from '../src/fgaa/stress/runner.ts';
import {
  BoundedBranchSynthesizer,
  DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
  synthesizeGuardPatches,
  type RawPatchProposal,
} from '../src/fgaa/stress/synthesizer.ts';
import type { StressPlanInput, StressReport } from '../src/fgaa/stress/types.ts';

// ============================================================================
// Mock Laplace Worker Harness (Supports ATK Buffs, NP Charge, Buster Bonus, Follow-Up)
// ============================================================================

function makeBundle(dataVersion = 20261226): BattleInputBundle {
  return {
    inputFingerprint: 'c'.repeat(64),
    dataVersion,
    region: 'cn',
    questPhase: { id: 94000099, phase: 3, name: '90++ Guard Synth Test Quest' },
    servants: {
      '105400': { id: 105400, cards: [3, 1, 1, 2, 2] }, // Q, A, A, B, B
      '100600': { id: 100600, cards: [3, 1, 1, 2, 2] },
      '103600': { id: 103600, cards: [3, 1, 1, 2, 2] },
    },
    craftEssences: {},
    commandCodes: {},
    mysticCodes: {
      '1': {
        id: 1,
        name: 'Decisive Battle Uniform',
        skills: [
          { id: 101, name: '全体攻击力提升', detail: 'ATK Up 30%', functions: [{ funcType: 'addState' }] },
          { id: 102, name: 'NP 充能 20%', detail: 'Gain NP 20%', functions: [{ funcType: 'gainNp' }] },
          { id: 103, name: '指令卡洗牌', detail: 'Card Shuffle', functions: [{ funcType: 'cardReset' }] },
        ],
      },
    },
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

function makeTestFormation() {
  const f = emptyFormation();
  f.slots[0].svtId = 105400;
  f.slots[1].svtId = 100600;
  f.slots[2].svtId = 103600;
  return f;
}

interface SynthKernelMechanics {
  /** Wave 2 base NP damage at 1.00 roll (default 108889 => 98000 at 0.90, 2000 short of 100000). */
  w2BaseNpDamage?: number;
  /** Bonus NP damage multiplier when Master Skill 1 (ATK buff) is active on this turn (default 1.25). */
  masterSkill1Multiplier?: number;
  /** Bonus face card damage for each Buster face card (cardIndex 3 or 4) selected on attack (default 0). */
  busterFaceBonus?: number;
  /** Starting NP for slot 0 on Wave 2 (in 0.01% units, default 10000 = 100%). */
  w2StartNp?: number;
  /** NP granted by Master Skill 2 (in 0.01% units, default 2000 = 20%). */
  masterSkill2NpGain?: number;
  /** Follow-up face attack damage when no NP is used (default 15000). */
  faceAttackDamage?: number;
  /** Require W3 slot 0 NP to stay >= 10000 (W3 clears iff NP is used and >= 10000). */
  w3StartNp?: number;
}

function createSynthLaplaceClient(mech: SynthKernelMechanics = {}): LaplaceWorkerClient {
  const w2BaseNp = mech.w2BaseNpDamage ?? 108_889;
  const m1Mult = mech.masterSkill1Multiplier ?? 1.25;
  const busterBonus = mech.busterFaceBonus ?? 0;
  const w2StartNp = mech.w2StartNp ?? 10_000;
  const m2NpGain = mech.masterSkill2NpGain ?? 2_000;
  const faceDmg = mech.faceAttackDamage ?? 15_000;
  const w3StartNp = mech.w3StartNp ?? 10_000;

  interface MockSession {
    wave: number;
    turn: number;
    random: number;
    enemyHp: number;
    won: boolean;
    finished: boolean;
    failed: boolean;
    allyNp: [number, number, number];
    atkBuffTurns: number;
    usedMasterSkills: Set<number>;
  }

  const sessions = new Map<string, MockSession>();
  let nextId = 1;
  const listeners = new Set<(event: MessageEvent | ErrorEvent) => void>();

  const waveHp = (wave: number) => (wave === 1 ? 60_000 : wave === 2 ? 100_000 : 90_000);
  const waveBaseNp = (wave: number) => (wave === 1 ? 80_000 : wave === 2 ? w2BaseNp : 120_000);

  const makeSnapshot = (id: string, s: MockSession): BattleSnapshot => ({
    sessionId: id,
    snapshotId: 'c'.repeat(64),
    dataVersion: 20261226,
    questId: 94000099,
    questName: '90++ Guard Synth Quest',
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
      skills: [0, 1, 2].map((sk) => ({ id: sk + 1, name: `S${sk + 1}`, cd: 0, available: true })),
      npInfo: { cardType: 2, available: s.allyNp[slot] >= 9901 },
      buffs: [],
      targeted: slot === 0,
      isSupport: false,
    })),
    backline: [null, null, null],
    mysticCode: {
      id: 1,
      name: 'Decisive Battle Uniform',
      skills: [0, 1, 2].map((idx) => ({
        id: 101 + idx,
        name: `M${idx + 1}`,
        cd: s.usedMasterSkills.has(idx) ? 12 : 0,
        available: !s.usedMasterSkills.has(idx),
      })),
    },
    cards: [0, 1, 2].flatMap((actor) =>
      [0, 1, 2, 3, 4].map((cardIndex) => ({
        actor,
        cardIndex,
        cardType: cardIndex === 0 ? 3 : cardIndex <= 2 ? 1 : 2, // 0=Q, 1..2=A, 3..4=B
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
        const id = `synth-sess-${nextId++}`;
        const s: MockSession = {
          wave: 1,
          turn: 1,
          random: typeof env.random === 'number' ? env.random : 900,
          enemyHp: waveHp(1),
          won: false,
          finished: false,
          failed: false,
          allyNp: [10_000, 10_000, 10_000],
          atkBuffTurns: 0,
          usedMasterSkills: new Set<number>(),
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
        } else if (action.kind === 'masterSkill') {
          if (s.usedMasterSkills.has(action.skill)) {
            emit({ id: req.id, ok: false, error: { code: 'master_skill_unavailable', message: 'cooldown' } });
            return;
          }
          s.usedMasterSkills.add(action.skill);
          if (action.skill === 0) {
            s.atkBuffTurns = 1;
          } else if (action.skill === 1) {
            const target = typeof action.ally === 'number' ? action.ally : 0;
            s.allyNp[target] = Math.min(30_000, s.allyNp[target] + m2NpGain);
          }
        } else if (action.kind === 'skill') {
          // Servant skill 0 grants small ATK buff, skill 1 grants +15% NP
          if (action.skill === 0) {
            s.atkBuffTurns = Math.max(s.atkBuffTurns, 1);
          } else if (action.skill === 1) {
            const target = typeof action.ally === 'number' ? action.ally : action.actor;
            s.allyNp[target] = Math.min(30_000, s.allyNp[target] + 1_500);
          }
        } else if (action.kind === 'attack') {
          const npCard = action.cards.find((c) => c.card === 'np');
          if (npCard && s.allyNp[npCard.actor] < 9901) {
            emit({ id: req.id, ok: false, error: { code: 'card_unavailable', message: 'np_not_ready' } });
            return;
          }
          const mult = s.atkBuffTurns > 0 ? m1Mult : 1.0;
          const busterCount = action.cards.filter(
            (c) => typeof c.card === 'number' && (c.card === 3 || c.card === 4),
          ).length;
          const dmg = npCard
            ? Math.floor((waveBaseNp(s.wave) * mult * s.random) / 1000) + busterCount * busterBonus
            : Math.floor(faceDmg * mult) + busterCount * busterBonus;

          if (npCard) {
            s.allyNp[npCard.actor] = 0;
          }
          s.atkBuffTurns = Math.max(0, s.atkBuffTurns - 1);
          s.enemyHp = Math.max(0, s.enemyHp - dmg);

          if (s.enemyHp <= 0) {
            if (s.wave >= 3) {
              s.won = true;
              s.finished = true;
            } else {
              s.wave += 1;
              s.turn += 1;
              s.enemyHp = waveHp(s.wave);
              s.allyNp =
                s.wave === 2
                  ? [w2StartNp, 10_000, 10_000]
                  : [w3StartNp, 10_000, 10_000];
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
    terminate() {
      listeners.clear();
    },
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
  };

  return new LaplaceWorkerClient({ workerFactory: () => worker });
}

// ============================================================================
// 1. W2 Damage Shortfall -> Unused Master ATK Buff & Buster Card Lock (W3 Intact)
// ============================================================================

test('W2 0.90 shortfall with unused Master ATK buff: synthesizer lifts pass rate to 100% while preserving W3 NP loop', async () => {
  const client = createSynthLaplaceClient({ w2BaseNpDamage: 108_889, masterSkill1Multiplier: 1.25 });
  const input: StressPlanInput = {
    planId: 'plan-w2-atk-buff',
    formation: makeTestFormation(),
    skillCommand: '4,#,4,#,4',
    bundle: makeBundle(),
  };

  const baseline = await runStressTest({
    input,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'w2-atk-seed',
    },
    client,
  });

  assert.equal(baseline.simPassRate, 0);
  assert.equal(baseline.failureClusters[0]?.category, 'damage_shortfall');
  assert.equal(baseline.failureClusters[0]?.wave, 2);
  assert.equal(baseline.failureClusters[0]?.worstDeficit.value, 2000);

  const result = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: true,
      p0Only: true,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'w2-atk-seed',
    },
    client,
  });

  assert.ok(result.candidates.length >= 1, 'Expected at least 1 guard patch candidate');
  assert.ok(result.candidates.length <= 3, 'Pareto ranking caps output to top 3 candidates');

  const top = result.candidates[0];
  assert.equal(top.capabilityTier, 'P0');
  assert.equal(top.execSafe, true);
  assert.equal(top.beforeSimPassRate, 0);
  assert.equal(top.afterSimPassRate, 1);
  assert.equal(top.afterExecSafePassRate, 1);
  assert.ok(top.diffEntries.length >= 1, 'Candidate must carry structured diffEntries');

  // Verify W3 wave pass rate is 100% (W3 NP loop was NOT broken!)
  const w3Stat = top.verificationReport.wavePassRates.find((w) => w.wave === 3);
  assert.equal(w3Stat?.simPassRate, 1);
  assert.equal(top.verificationReport.worstTurns, 3);
});

test('W2 shortfall with allowUnusedSkills=false: GuardCardOrder locks Buster face cards to raise pass rate', async () => {
  // NP deals 98,000 at 0.90; locking a Buster card adds +3,000 damage -> 101,000 clears W2!
  const client = createSynthLaplaceClient({
    w2BaseNpDamage: 108_889,
    busterFaceBonus: 3_000,
  });
  const input: StressPlanInput = {
    planId: 'plan-w2-card-lock',
    formation: makeTestFormation(),
    skillCommand: '4,#,4,#,4',
    bundle: makeBundle(),
  };

  const baseline = await runStressTest({
    input,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 48,
      targetTurnLimit: 3,
      seed: 'w2-buster-lock',
    },
    client,
  });

  assert.ok(baseline.simPassRate < 1, 'Baseline should fail on hands without auto-picked Buster');

  const result = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: false,
      allowMasterShuffle: false,
      maxFollowupTurns: 0,
      p0Only: true,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 48,
      targetTurnLimit: 3,
      seed: 'w2-buster-lock',
    },
    client,
  });

  const cardLockPatch = result.candidates.find((c) => c.templateKind === 'GuardCardOrder');
  assert.ok(cardLockPatch, 'Expected a GuardCardOrder patch locking Buster cards');
  assert.equal(cardLockPatch.capabilityTier, 'P0');
  assert.equal(cardLockPatch.execSafe, true);
  assert.ok(
    cardLockPatch.afterSimPassRate > baseline.simPassRate,
    `Expected card lock pass rate (${cardLockPatch.afterSimPassRate}) > baseline (${baseline.simPassRate})`,
  );
  // Ensure no unused skill was injected when allowUnusedSkills=false
  const hasAddedSkill = cardLockPatch.patchedPlan.turns.some((t) =>
    t.actions.some((a) => a.type === 'masterSkill' || a.type === 'useSkill'),
  );
  assert.equal(hasAddedSkill, false);
});

// ============================================================================
// 2. P2 / Sim-Only Capability Gate (p0Only=true filters vs p0Only=false labels)
// ============================================================================

test('P2 capability gate: enemy_resource.hp patch is rejected under p0Only=true and labeled sim_only/execSafe=false under p0Only=false', async () => {
  const client = createSynthLaplaceClient({ w2BaseNpDamage: 108_889, masterSkill1Multiplier: 1.25 });
  const input: StressPlanInput = {
    planId: 'plan-p2-gate',
    formation: makeTestFormation(),
    skillCommand: '4,#,4,#,4',
    bundle: makeBundle(),
  };

  const baseline = await runStressTest({
    input,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'p2-gate-seed',
    },
    client,
  });

  // Construct an explicit P2-only proposal relying on exact numeric enemy HP (`enemy_resource.hp`)
  const p2Plan: ConditionalBattlePlan = {
    version: 1,
    totalWaves: 3,
    turns: [
      {
        id: 't1',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 't1-pk',
            type: 'pickCards',
            defaultPick: {
              kind: 'pick',
              pick: {
                slots: [{ kind: 'np', member: { kind: 'frontSlot', slot: 1 } }, { kind: 'auto' }, { kind: 'auto' }],
              },
            },
          },
        ],
      },
      {
        id: 't2',
        wave: 2,
        turn: 2,
        actions: [
          {
            id: 'p2-hp-gate',
            type: 'branch',
            onUnknown: {
              policy: 'fallback',
              actions: [{ id: 'p2-m1-fb', type: 'masterSkill', skillSlot: 1 }],
            },
            branches: [
              {
                id: 'p2-buff',
                actions: [{ id: 'p2-m1', type: 'masterSkill', skillSlot: 1 }],
              },
            ],
            routes: [
              {
                id: 'p2-r1',
                when: {
                  kind: 'atomic',
                  subject: 'enemy_resource',
                  attribute: 'hp',
                  op: 'gte',
                  value: 100_000,
                },
                targetBranchId: 'p2-buff',
              },
            ],
            defaultBranchId: null,
          },
          {
            id: 't2-pk',
            type: 'pickCards',
            defaultPick: {
              kind: 'pick',
              pick: {
                slots: [{ kind: 'np', member: { kind: 'frontSlot', slot: 1 } }, { kind: 'auto' }, { kind: 'auto' }],
              },
            },
          },
        ],
      },
      {
        id: 't3',
        wave: 3,
        turn: 3,
        actions: [
          {
            id: 't3-pk',
            type: 'pickCards',
            defaultPick: {
              kind: 'pick',
              pick: {
                slots: [{ kind: 'np', member: { kind: 'frontSlot', slot: 1 } }, { kind: 'auto' }, { kind: 'auto' }],
              },
            },
          },
        ],
      },
    ],
  };

  const p2Proposal: RawPatchProposal = {
    id: 'explicit-p2-enemy-hp-patch',
    templateKind: 'GuardCardOrder',
    title: 'W2 按敌方数值 HP 补开加攻（P2）',
    rationale: '依赖 P2 enemy_resource.hp 条件',
    addedSteps: 2,
    depth: 1,
    patchedPlan: p2Plan,
    diffEntries: [
      { op: 'add', path: 'turns[1].actions[0]', wave: 2, turn: 2, summary: '添加 P2 敌方 HP 条件分支' },
    ],
  };

  // Case A: p0Only = true -> P2 proposal MUST be filtered out!
  const p0Result = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: false,
      allowMasterShuffle: false,
      maxFollowupTurns: 0,
      p0Only: true,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'p2-gate-seed',
    },
    extraProposals: [p2Proposal],
    client,
  });

  assert.ok(p0Result.filteredSimOnlyCount >= 1, 'P2 proposal must be counted in filteredSimOnlyCount');
  assert.equal(
    p0Result.candidates.some((c) => c.capabilityTier === 'sim_only' || !c.execSafe),
    false,
    'p0Only=true MUST NOT return any sim_only or non-execSafe candidate',
  );

  // Case B: p0Only = false -> P2 proposal is returned ONLY labeled sim_only & execSafe=false!
  const openResult = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: false,
      allowMasterShuffle: false,
      maxFollowupTurns: 0,
      p0Only: false,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'p2-gate-seed',
    },
    extraProposals: [p2Proposal],
    client,
  });

  const p2Cand = openResult.candidates.find((c) => c.id === 'explicit-p2-enemy-hp-patch');
  assert.ok(p2Cand, 'Expected P2 proposal to be evaluated under p0Only=false');
  assert.equal(p2Cand.capabilityTier, 'sim_only');
  assert.equal(p2Cand.execSafe, false);
  assert.equal(p2Cand.afterExecSafePassRate, 0);
  assert.equal(p2Cand.afterSimPassRate, 1);
});

// ============================================================================
// 3. GuardNpTopUp, GuardShuffleOnMiss, and GuardFollowupTurn Constraints
// ============================================================================

test('GuardNpTopUp: injects unused NP charge skill for W2 np_shortfall and respects allowUnusedSkills=false', async () => {
  // W2 starts at 85% NP (8500); Master Skill 2 grants +20% NP (2000) -> 105% NP!
  const client = createSynthLaplaceClient({
    w2BaseNpDamage: 120_000,
    w2StartNp: 8_500,
    masterSkill2NpGain: 2_000,
  });
  const input: StressPlanInput = {
    planId: 'plan-w2-np-shortfall',
    formation: makeTestFormation(),
    skillCommand: '4,#,4,#,4',
    bundle: makeBundle(),
  };

  const baseline = await runStressTest({
    input,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'np-topup-seed',
    },
    client,
  });

  assert.equal(baseline.simPassRate, 0);
  assert.equal(baseline.failureClusters[0]?.category, 'np_shortfall');
  assert.equal(baseline.failureClusters[0]?.wave, 2);

  // Allowed unused skills -> GuardNpTopUp solves W2 NP deficit to 100%
  const allowed = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: true,
      p0Only: true,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'np-topup-seed',
    },
    client,
  });

  const npPatch = allowed.candidates.find((c) => c.templateKind === 'GuardNpTopUp');
  assert.ok(npPatch, 'Expected GuardNpTopUp candidate');
  assert.equal(npPatch.capabilityTier, 'P0');
  assert.equal(npPatch.execSafe, true);
  assert.equal(npPatch.afterSimPassRate, 1);

  // Disallowed unused skills -> zero GuardNpTopUp patches emitted
  const disallowed = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: false,
      p0Only: true,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'np-topup-seed',
    },
    client,
  });

  assert.equal(
    disallowed.candidates.some((c) => c.templateKind === 'GuardNpTopUp'),
    false,
    'allowUnusedSkills=false must never emit GuardNpTopUp',
  );
});

test('GuardShuffleOnMiss: strictly respects allowMasterShuffle=false and lifts card_condition_miss when enabled', async () => {
  // Pure conditional plan requiring >= 1 Buster card from slot-1 on T1, else pause
  const strictBusterPlan: ConditionalBattlePlan = {
    version: 1,
    totalWaves: 1,
    turns: [
      {
        id: 't1-strict-buster',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'pk-strict-buster',
            type: 'pickCards',
            rules: [
              {
                id: 'need-slot1-buster',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'buster',
                  member: { kind: 'instance', instanceId: 'slot-1' },
                  op: 'gte',
                  value: 1,
                },
                pick: {
                  slots: [
                    { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' }, colors: ['buster'] },
                    { kind: 'auto' },
                    { kind: 'auto' },
                  ],
                },
              },
            ],
            defaultPick: { kind: 'pause', reason: 'missing_slot1_buster' },
          },
        ],
      },
    ],
  };

  const input: StressPlanInput = {
    planId: 'plan-shuffle-miss',
    formation: makeTestFormation(),
    conditionalPlan: strictBusterPlan,
    servantDecks: {
      'slot-1': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-2': ['quick', 'arts', 'arts', 'buster', 'buster'],
      'slot-3': ['quick', 'arts', 'arts', 'buster', 'buster'],
    },
  };

  const baseline = await runStressTest({
    input,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 64,
      seed: 'shuffle-seed',
    },
  });

  assert.ok(baseline.simPassRate < 1, 'Baseline must miss slot-1 Buster on some deals');
  assert.equal(baseline.failureClusters[0]?.category, 'card_condition_miss');

  // allowMasterShuffle=false -> NEVER emit shuffle
  const noShuffle = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowMasterShuffle: false,
      p0Only: false,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 64,
      seed: 'shuffle-seed',
    },
  });
  assert.equal(
    noShuffle.candidates.some((c) => c.templateKind === 'GuardShuffleOnMiss'),
    false,
    'allowMasterShuffle=false must never emit GuardShuffleOnMiss',
  );

  // allowMasterShuffle=true, p0Only=false -> emits GuardShuffleOnMiss (P1 live-safe) and raises pass rate
  const withShuffle = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowMasterShuffle: true,
      p0Only: false,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 64,
      seed: 'shuffle-seed',
    },
  });

  const shuffleCand = withShuffle.candidates.find((c) => c.templateKind === 'GuardShuffleOnMiss');
  assert.ok(shuffleCand, 'Expected GuardShuffleOnMiss when allowMasterShuffle=true');
  assert.equal(shuffleCand.capabilityTier, 'P1');
  assert.equal(shuffleCand.execSafe, true);
  assert.ok(
    shuffleCand.afterSimPassRate > baseline.simPassRate,
    `Expected shuffle pass rate (${shuffleCand.afterSimPassRate}) > baseline (${baseline.simPassRate})`,
  );
});

test('GuardFollowupTurn: respects maxFollowupTurns=0 and clears W2 residual HP via stillInPrevWave when maxFollowupTurns=1', async () => {
  const client = createSynthLaplaceClient({
    w2BaseNpDamage: 108_889,
    busterFaceBonus: 0,
    faceAttackDamage: 15_000,
  });
  const input: StressPlanInput = {
    planId: 'plan-followup-guard',
    formation: makeTestFormation(),
    skillCommand: '4,#,4,#,4',
    bundle: makeBundle(),
  };

  const baseline = await runStressTest({
    input,
    config: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'followup-seed',
    },
    client,
  });

  assert.equal(baseline.simPassRate, 0);

  // maxFollowupTurns = 0 -> never emits GuardFollowupTurn
  const zeroFu = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: false,
      maxFollowupTurns: 0,
      p0Only: true,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'followup-seed',
    },
    client,
  });
  assert.equal(
    zeroFu.candidates.some((c) => c.templateKind === 'GuardFollowupTurn'),
    false,
    'maxFollowupTurns=0 must never emit GuardFollowupTurn',
  );

  // maxFollowupTurns = 1 -> emits P0 stillInPrevWave follow-up branch clearing W2 + W3 in 4T!
  const oneFu = await synthesizeGuardPatches({
    input,
    baselineReport: baseline,
    constraints: {
      ...DEFAULT_GUARD_SYNTHESIS_CONSTRAINTS,
      allowUnusedSkills: false,
      maxFollowupTurns: 1,
      p0Only: true,
    },
    stressConfig: {
      profile: 'fast',
      rngMode: 'min_0.9',
      critPolicy: 'guaranteed_only',
      sampleCount: 16,
      targetTurnLimit: 3,
      seed: 'followup-seed',
    },
    client,
  });

  const fuCand = oneFu.candidates.find((c) => c.templateKind === 'GuardFollowupTurn');
  assert.ok(fuCand, 'Expected GuardFollowupTurn candidate when maxFollowupTurns=1');
  assert.equal(fuCand.capabilityTier, 'P0');
  assert.equal(fuCand.execSafe, true);
  assert.equal(fuCand.afterSimPassRate, 1);
  assert.equal(fuCand.verificationReport.worstTurns, 4);
});

// ============================================================================
// 4. AI Tools End-to-End: battle.stressTest & battle.synthesizeGuard (Read-Only / Draft-Only)
// ============================================================================

test('AI tools battle.stressTest and battle.synthesizeGuard create StressReport & GuardPatch artifacts without mutating BattleDraft', async () => {
  const client = createSynthLaplaceClient({ w2BaseNpDamage: 108_889, masterSkill1Multiplier: 1.25 });
  const registry = new HostToolRegistry();
  registerVerifyBattleTools(registry, { client });

  assert.ok(registry.get('battle.stressTest'), 'battle.stressTest must be registered');
  assert.ok(registry.get('battle.synthesizeGuard'), 'battle.synthesizeGuard must be registered');

  const artifacts = new ArtifactStore();
  const scope = { profileId: 'prof-test', region: 'CN' as const };
  const ctx = {
    scope,
    sessionScope: 'chat' as const,
    artifacts,
    allowedTools: new Set(['battle.stressTest', 'battle.synthesizeGuard']),
  };

  const draftData: BattleDraftData = {
    draftId: 'draft-w2-shortfall',
    name: '90++ W2 Shortfall Draft',
    slots: [
      { position: 1, role: 'own', servantId: 105400, name: 'Svt 1' },
      { position: 2, role: 'own', servantId: 100600, name: 'Svt 2' },
      { position: 3, role: 'own', servantId: 103600, name: 'Svt 3' },
    ],
    wavesPlan: [
      { wave: 1, attackerPosition: 1, baseNpDamageAtNp1: 80_000, npGainPercent: 100, skillClicks: 0 },
      { wave: 2, attackerPosition: 1, baseNpDamageAtNp1: 108_889, npGainPercent: 100, skillClicks: 0 },
      { wave: 3, attackerPosition: 1, baseNpDamageAtNp1: 120_000, npGainPercent: 100, skillClicks: 0 },
    ],
    formation: makeTestFormation(),
    autoskillCmd: '4,#,4,#,4',
    battleBundle: makeBundle(),
  };

  const draftRef = artifacts.put({
    type: 'BattleDraft',
    scope,
    summary: draftData.name,
    data: draftData,
    source: 'test',
  });
  const draftBeforeJson = JSON.stringify(artifacts.get<BattleDraftData>(draftRef.refId, scope).data);

  // Step 1: Invoke battle.stressTest
  const stressOut = await registry.invoke(
    'battle.stressTest',
    {
      draftRef: draftRef.refId,
      profile: 'fast',
      seedConfig: {
        rngMode: 'min_0.9',
        sampleCount: 16,
        targetTurnLimit: 3,
        seed: 'ai-tool-seed',
      },
    },
    ctx,
  );

  assert.equal(stressOut.status, 'ok');
  assert.ok(stressOut.artifactRef, 'battle.stressTest must produce a StressReport artifactRef');
  const storedReport = artifacts.get<StressReport>(stressOut.artifactRef!, scope);
  assert.equal(storedReport.type, 'StressReport');
  assert.equal(storedReport.data.simPassRate, 0);
  assert.equal(storedReport.data.failureClusters[0]?.category, 'damage_shortfall');

  // Step 2: Invoke battle.synthesizeGuard
  const synthOut = await registry.invoke(
    'battle.synthesizeGuard',
    {
      draftRef: draftRef.refId,
      stressReportRef: stressOut.artifactRef!,
      constraints: {
        allowUnusedSkills: true,
        allowMasterShuffle: false,
        maxFollowupTurns: 0,
        p0Only: true,
      },
    },
    ctx,
  );

  assert.equal(synthOut.status, 'ok');
  assert.ok(synthOut.artifactRef, 'battle.synthesizeGuard must return top GuardPatch artifactRef');
  const synthPayload = synthOut.data as {
    candidates: Array<{ capabilityTier: string; afterSimPassRate: number }>;
    patchArtifactRefs: string[];
  };
  assert.ok(synthPayload.candidates.length >= 1 && synthPayload.candidates.length <= 3);
  assert.equal(synthPayload.patchArtifactRefs.length, synthPayload.candidates.length);
  assert.equal(synthPayload.candidates[0].capabilityTier, 'P0');
  assert.equal(synthPayload.candidates[0].afterSimPassRate, 1);

  const storedPatch = artifacts.get<{ readOnlyDraft: boolean }>(
    synthPayload.patchArtifactRefs[0],
    scope,
  );
  assert.equal(storedPatch.type, 'GuardPatch');
  assert.equal(storedPatch.data.readOnlyDraft, true);

  // Step 3: Verify original BattleDraft artifact was NEVER mutated!
  const draftAfterRec = artifacts.get<BattleDraftData>(draftRef.refId, scope);
  assert.equal(draftAfterRec.version, 1);
  assert.equal(JSON.stringify(draftAfterRec.data), draftBeforeJson);

  // Sanity check class instantiation directly as well
  const directSynth = new BoundedBranchSynthesizer();
  assert.ok(directSynth);
});
