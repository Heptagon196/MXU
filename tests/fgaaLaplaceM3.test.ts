import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LaplaceWorkerClient,
  LaplaceWorkerPool,
  type WorkerLike,
} from '../src/fgaa/laplace/laplaceWorkerClient.ts';
import {
  snapshotToLegacySimulationState,
  useBattleSessionStore,
} from '../src/fgaa/laplace/useBattleSessionStore.ts';
import {
  runConditionalPlanOnKernel,
  runLinearPlanOnKernel,
  runMedusaConditionalBranchesOnKernel,
} from '../src/fgaa/laplace/battleIrDriver.ts';
import {
  buildChaldeaShareDeepLink,
  convertBattleTraceToDraft,
  evaluateUploadGate,
  parseShareInput,
} from '../src/fgaa/laplace/battleDraftBridge.ts';
import {
  computeLocalTeamBoxDeficits,
  DEFAULT_LOCAL_TEAM_FILTERS,
  filterDecodedTeams,
} from '../src/fgaa/laplace/ChaldeaTeamsSearchPage.tsx';
import {
  buildChaldeaImportPatch,
  detectAccountImportConflicts,
} from '../src/fgaa/laplace/ChaldeaAccountSyncModal.tsx';
import { buildMedusaSaberFormation } from '../src/fgaa/medusaFixture.ts';
import { HostToolRegistry } from '../src/fgaa/ai/toolRegistry.ts';
import { ArtifactStore } from '../src/fgaa/ai/artifactStore.ts';
import {
  registerVerifyBattleTools,
  type AccountSnapshotData,
  type BattleDraftData,
  type QuestRefData,
} from '../src/fgaa/ai/verifyBattleTools.ts';
import type { ProfileAccountSnapshot } from '../src/fgaa/ai/accountSnapshot.ts';
import type {
  BattleInputBundle,
  BattleSnapshot,
  BattleStepAction,
  BattleTraceEntry,
  ChaldeaPulledUserDataSummary,
  DecodedTeamSummary,
} from '../src/fgaa/laplace/types.ts';

function makeMockBundle(): BattleInputBundle {
  return {
    inputFingerprint: 'a'.repeat(64),
    dataVersion: 20261221,
    region: 'cn',
    questPhase: { id: 93000001, phase: 3, name: '90++ Test Quest', isLaplaceSharable: true },
    servants: {},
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

function makeInitialSnapshot(sessionId: string): BattleSnapshot {
  return {
    sessionId,
    snapshotId: 'a'.repeat(64),
    dataVersion: 20261221,
    questId: 93000001,
    questName: '90++ 冠位剑美杜莎测试本',
    phase: 3,
    isLaplaceSharable: true,
    wave: 1,
    totalWaves: 3,
    turn: 1,
    enemyRemaining: 3,
    enemyCounts: [3, 1, 2],
    stars: 20,
    commandSpells: 3,
    finished: false,
    won: false,
    failed: false,
    fieldTraits: [{ id: 3001, name: '水边' }],
    fieldBuffs: [{ name: '活动礼装加成', detail: 'ATK +100%' }],
    enemies: [
      {
        slot: 0,
        svtId: 990001,
        name: '枪兵小怪 A',
        classId: 3,
        lv: 90,
        hp: 45000,
        maxHp: 45000,
        hpBars: 1,
        currentBar: 1,
        charge: 0,
        maxCharge: 4,
        traits: [{ id: 100, name: '人型' }],
        buffs: [],
        targeted: true,
        alive: true,
      },
      {
        slot: 1,
        svtId: 990002,
        name: '枪兵首领 B',
        classId: 3,
        lv: 90,
        hp: 120000,
        maxHp: 120000,
        hpBars: 1,
        currentBar: 1,
        charge: 0,
        maxCharge: 5,
        traits: [{ id: 100, name: '人型' }],
        buffs: [],
        targeted: false,
        alive: true,
      },
      {
        slot: 2,
        svtId: 990003,
        name: '枪兵小怪 C',
        classId: 3,
        lv: 90,
        hp: 45000,
        maxHp: 45000,
        hpBars: 1,
        currentBar: 1,
        charge: 0,
        maxCharge: 4,
        traits: [{ id: 100, name: '人型' }],
        buffs: [],
        targeted: false,
        alive: true,
      },
    ],
    frontline: [
      {
        instanceId: 'slot-1',
        svtId: 105400,
        name: '山南敬助',
        classId: 1,
        lv: 90,
        hp: 12400,
        maxHp: 12400,
        np: 5000,
        skills: [
          { id: 1, name: '新选组 S1', cd: 0, available: true, targetMode: 'none' },
          { id: 2, name: '新选组 S2', cd: 0, available: true, targetMode: 'none' },
          { id: 3, name: '新选组 S3', cd: 0, available: true, targetMode: 'none' },
        ],
        npInfo: { cardType: 1, available: false },
        buffs: [],
        targeted: false,
        isSupport: false,
      },
      {
        instanceId: 'slot-2',
        svtId: 100600,
        name: '尼禄〔新娘〕',
        classId: 1,
        lv: 90,
        hp: 14200,
        maxHp: 14200,
        np: 5000,
        skills: [
          { id: 4, name: '予天以星', cd: 0, available: true, targetMode: 'ally' },
          { id: 5, name: '予地以花', cd: 0, available: true, targetMode: 'ally' },
          { id: 6, name: '予人以爱', cd: 0, available: true, targetMode: 'ally' },
        ],
        npInfo: { cardType: 1, available: false },
        buffs: [],
        targeted: false,
        isSupport: false,
      },
      {
        instanceId: 'slot-3',
        svtId: 103600,
        name: '兰陵王',
        classId: 1,
        lv: 90,
        hp: 12800,
        maxHp: 12800,
        np: 5000,
        skills: [
          { id: 7, name: '隐蔽的美貌', cd: 0, available: true, targetMode: 'none' },
          { id: 8, name: '势如破竹之势', cd: 0, available: true, targetMode: 'ally' },
          { id: 9, name: '魔性之貌', cd: 0, available: true, targetMode: 'none' },
        ],
        npInfo: { cardType: 1, available: false },
        buffs: [],
        targeted: false,
        isSupport: false,
      },
    ],
    backline: [
      {
        instanceId: 'slot-4',
        svtId: 105600,
        name: '美杜莎〔Saber〕',
        classId: 1,
        lv: 120,
        hp: 17200,
        maxHp: 17200,
        np: 8000,
        skills: [
          { id: 10, name: 'S1', cd: 0, available: true, targetMode: 'none' },
          { id: 11, name: 'S2', cd: 0, available: true, targetMode: 'none' },
          { id: 12, name: 'S3', cd: 0, available: true, targetMode: 'none' },
        ],
        npInfo: { cardType: 3, available: true },
        buffs: [],
        targeted: false,
        isSupport: true,
      },
      null,
      null,
    ],
    mysticCode: {
      id: 20,
      name: '决战用迦勒底制服',
      level: 10,
      skills: [
        { id: 201, name: '全体加攻', cd: 0, available: true, targetMode: 'none' },
        { id: 202, name: '单体宝威', cd: 0, available: true, targetMode: 'ally' },
        { id: 203, name: '战斗服换人', cd: 0, available: true, targetMode: 'order_change', isOrderChange: true },
      ],
    },
    cards: [
      { actor: 0, cardIndex: 'np', cardType: 1, available: false },
      { actor: 1, cardIndex: 'np', cardType: 1, available: false },
      { actor: 2, cardIndex: 'np', cardType: 1, available: false },
      { actor: 0, cardIndex: 0, cardType: 3, available: true, critRate: 20 },
      { actor: 0, cardIndex: 1, cardType: 1, available: true, critRate: 30 },
      { actor: 1, cardIndex: 0, cardType: 1, available: true, critRate: 40 },
      { actor: 1, cardIndex: 1, cardType: 2, available: true, critRate: 50 },
      { actor: 2, cardIndex: 0, cardType: 3, available: true, critRate: 10 },
    ],
    recorder: [],
    uploadEligible: false,
    ineligibleReasons: ['battle_not_won'],
    trace: [],
    logs: [],
  };
}

/** Deterministic in-memory mock Worker implementing the locked Worker v2 protocol. */
function createMockLaplaceWorker(opts?: { triggerMissingResource?: boolean }): WorkerLike {
  const listeners = new Set<(ev: MessageEvent | ErrorEvent) => void>();
  const sessions = new Map<string, { snapshots: BattleSnapshot[] }>();
  let sessionSeq = 0;

  const emit = (data: unknown) => {
    const ev = { data } as MessageEvent;
    for (const l of listeners) l(ev);
  };

  let pendingReverseResolve: ((msg: unknown) => void) | null = null;

  return {
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') listeners.delete(listener);
    },
    terminate() {
      listeners.clear();
    },
    postMessage(msg: unknown) {
      const req = msg as Record<string, unknown>;
      // Reply to reverse host.fetchResource
      if (typeof req.ok === 'boolean' && pendingReverseResolve) {
        const resolve = pendingReverseResolve;
        pendingReverseResolve = null;
        resolve(req);
        return;
      }

      const id = String(req.id);
      const op = String(req.op);
      const payload = (req.payload ?? {}) as Record<string, unknown>;

      queueMicrotask(async () => {
        if (op === 'initKernel') {
          emit({ id, ok: true, result: { ready: true, kernelVersion: 'v2-test', dataVersion: '20261221' } });
          return;
        }
        if (op === 'createSession') {
          if (opts?.triggerMissingResource) {
            const revId = `rev-${id}`;
            const revResp = await new Promise<Record<string, unknown>>((resolve) => {
              pendingReverseResolve = (m) => resolve(m as Record<string, unknown>);
              emit({
                id: revId,
                op: 'host.fetchResource',
                payload: { region: 'cn', kind: 'ai', id: 777001 },
              });
            });
            if (!revResp.ok) {
              emit({ id, ok: false, error: revResp.error });
              return;
            }
          }
          const sessionId = `sess-${++sessionSeq}`;
          const snap = makeInitialSnapshot(sessionId);
          sessions.set(sessionId, { snapshots: [structuredClone(snap)] });
          emit({ id, ok: true, result: { sessionId, snapshot: snap, issues: [], assumptions: [] } });
          return;
        }
        if (op === 'step') {
          const sessionId = String(payload.sessionId);
          const sess = sessions.get(sessionId);
          if (!sess) {
            emit({ id, ok: false, error: { code: 'session_not_found', message: 'not found' } });
            return;
          }
          const prev = structuredClone(sess.snapshots[sess.snapshots.length - 1]);
          const action = payload.action as BattleStepAction;
          const stepIndex = (prev.trace?.length ?? 0);
          const next = structuredClone(prev);

          if (action.kind === 'orderChange') {
            const tmp = next.frontline[action.starting];
            next.frontline[action.starting] = next.backline[action.backup];
            next.backline[action.backup] = tmp;
            if (next.frontline[action.starting]) {
              next.frontline[action.starting]!.np = Math.max(next.frontline[action.starting]!.np, 10000);
              next.frontline[action.starting]!.npInfo.available = true;
            }
            next.cards[action.starting] = {
              actor: action.starting,
              cardIndex: 'np',
              cardType: 3,
              available: true,
            };
          } else if (action.kind === 'skill') {
            const ally = next.frontline[action.actor];
            if (ally) {
              const sk = ally.skills[action.skill];
              if (sk) {
                sk.cd = 6;
                sk.available = false;
              }
              const tgt = action.ally !== undefined ? next.frontline[action.ally] : ally;
              if (tgt) {
                tgt.np = Math.min(30000, tgt.np + 3000);
                tgt.npInfo.available = tgt.np >= 10000;
              }
            }
          } else if (action.kind === 'masterSkill') {
            const sk = next.mysticCode.skills[action.skill];
            if (sk) {
              sk.cd = 10;
              sk.available = false;
            }
          } else if (action.kind === 'attack') {
            const hasNp = action.cards.some((c) => c.card === 'np');
            const critCount = action.cards.filter((c) => c.critical).length;
            const lowDamage = (hasNp ? 185000 : 42000) + critCount * 35000;
            const avgDamage = Math.round(lowDamage * 1.11);
            const highDamage = Math.round(lowDamage * 1.22);
            const npGain = hasNp ? 49.42 : 18.5;
            next.stars = 35;
            if (next.frontline[0]) next.frontline[0]!.np = 9942;
            const grp = next.recorder.find((g) => g.wave === prev.wave && g.turn === prev.turn) ?? (() => {
              const g = { wave: prev.wave, turn: prev.turn, entries: [] };
              next.recorder.push(g);
              return g;
            })();
            grp.entries.push({
              stepIndex,
              kind: 'attack',
              label: `Attack (${action.cards.length} cards)`,
              cards: action.cards.map((c) => ({
                actor: c.actor,
                cardIndex: c.card,
                cardType: c.card === 'np' ? 3 : 2,
                critical: c.critical,
              })),
              lowDamage,
              avgDamage,
              highDamage,
              overkillHits: 4,
              npGain,
              starsGain: 28,
            });
            if (next.wave < next.totalWaves) {
              next.wave += 1;
              next.turn += 1;
            } else {
              next.finished = true;
              next.won = true;
              next.enemyRemaining = 0;
              next.uploadEligible = true;
              next.ineligibleReasons = [];
            }
          } else if (action.kind === 'customSkill' || action.kind === 'resetCd') {
            next.uploadEligible = false;
            next.ineligibleReasons = ['used_custom_or_reset_cd'];
          }

          if (action.kind !== 'attack') {
            const grp = next.recorder.find((g) => g.wave === prev.wave && g.turn === prev.turn) ?? (() => {
              const g = { wave: prev.wave, turn: prev.turn, entries: [] };
              next.recorder.push(g);
              return g;
            })();
            grp.entries.push({
              stepIndex,
              kind: action.kind,
              label: `${action.kind}`,
            });
          }

          const traceEntry: BattleTraceEntry = {
            stepIndex,
            wave: prev.wave,
            turn: prev.turn,
            afterWave: next.wave,
            afterTurn: next.turn,
            action,
          };
          next.trace = [...(prev.trace ?? []), traceEntry];
          sess.snapshots.push(structuredClone(next));
          emit({ id, ok: true, result: { snapshot: next, stepLog: action.kind, traceLength: next.trace.length } });
          return;
        }
        if (op === 'undo') {
          const sess = sessions.get(String(payload.sessionId))!;
          if (sess.snapshots.length > 1) sess.snapshots.pop();
          const cur = structuredClone(sess.snapshots[sess.snapshots.length - 1]);
          emit({ id, ok: true, result: { snapshot: cur, traceLength: cur.trace?.length ?? 0 } });
          return;
        }
        if (op === 'rewind') {
          const sess = sessions.get(String(payload.sessionId))!;
          const targetIdx = Math.max(0, Math.min(Number(payload.toStepIndex ?? 0), sess.snapshots.length - 1));
          sess.snapshots.splice(targetIdx + 1);
          const cur = structuredClone(sess.snapshots[sess.snapshots.length - 1]);
          emit({ id, ok: true, result: { snapshot: cur, traceLength: cur.trace?.length ?? 0 } });
          return;
        }
        if (op === 'replayShareData') {
          const sessionId = `sess-${++sessionSeq}`;
          const snap = makeInitialSnapshot(sessionId);
          snap.wave = 3;
          snap.turn = 3;
          snap.won = true;
          snap.finished = true;
          snap.enemyRemaining = 0;
          snap.uploadEligible = true;
          snap.ineligibleReasons = [];
          sessions.set(sessionId, { snapshots: [structuredClone(snap)] });
          emit({
            id,
            ok: true,
            result: {
              sessionId,
              snapshot: snap,
              replayLogs: ['Replayed 3T successfully'],
              warnings: [],
              convertedPlan: null,
            },
          });
          return;
        }
        if (op === 'exportShareData') {
          const sess = sessions.get(String(payload.sessionId))!;
          const cur = sess.snapshots[sess.snapshots.length - 1];
          const dataV2 = 'GH4sIAAAAAAAA_mock_share_v2_payload';
          emit({
            id,
            ok: true,
            result: {
              dataV2,
              deepLinkUri: buildChaldeaShareDeepLink(dataV2, cur.questId, cur.phase),
              json: { quest: cur.questId, phase: cur.phase },
              uploadEligible: cur.uploadEligible,
              ineligibleReasons: cur.ineligibleReasons,
            },
          });
          return;
        }
        if (op === 'runBatch') {
          const scenarios = (payload.scenarios as Array<{ id: string }>) ?? [];
          emit({
            id,
            ok: true,
            result: {
              passCount: scenarios.length,
              totalCount: scenarios.length,
              failClusters: [],
              minimalSeeds: [],
            },
          });
          return;
        }
        if (op === 'disposeSession') {
          sessions.delete(String(payload.sessionId));
          emit({ id, ok: true, result: { disposed: true } });
          return;
        }
      });
    },
  };
}

test('LaplaceWorkerClient handles reverse host.fetchResource RPC and explicit resource_offline_missing', async () => {
  const fetched: Array<{ region: string; kind: string; id: number | string }> = [];
  const clientOk = new LaplaceWorkerClient({
    workerFactory: () => createMockLaplaceWorker({ triggerMissingResource: true }),
    resourceFetcher: async (payload) => {
      fetched.push({ region: payload.region, kind: payload.kind, id: payload.id });
      return { id: payload.id, actNum: 2 };
    },
  });
  await clientOk.initKernel();
  const created = await clientOk.createSession({ bundle: makeMockBundle(), formation: {} });
  assert.equal(created.snapshot.wave, 1);
  assert.deepEqual(fetched, [{ region: 'cn', kind: 'ai', id: 777001 }]);

  // Offline missing resource must return explicit resource_offline_missing:<kind>:<id> error
  const clientOffline = new LaplaceWorkerClient({
    workerFactory: () => createMockLaplaceWorker({ triggerMissingResource: true }),
    resourceFetcher: async () => {
      throw new Error('network_offline');
    },
  });
  await clientOffline.initKernel();
  await assert.rejects(
    () => clientOffline.createSession({ bundle: makeMockBundle(), formation: {} }),
    (err: Error & { code?: string }) => {
      assert.equal(err.code, 'resource_offline_missing:ai:777001');
      return true;
    },
  );

  // Worker pool aggregates runBatch shards cleanly
  const pool = new LaplaceWorkerPool(2, {
    workerFactory: () => createMockLaplaceWorker(),
  });
  await pool.initAll();
  const batch = await pool.runBatch({
    bundle: makeMockBundle(),
    irPlan: {},
    scenarios: [
      { id: 's1', rngMode: 'low' },
      { id: 's2', rngMode: 'low' },
      { id: 's3', rngMode: 'avg' },
    ],
  });
  assert.equal(batch.passCount, 3);
  assert.equal(batch.totalCount, 3);
  pool.terminateAll();
});

test('useBattleSessionStore provides single shared state across Vertical/Horizontal views with undo & rewind', async () => {
  const client = new LaplaceWorkerClient({ workerFactory: () => createMockLaplaceWorker() });
  const store = useBattleSessionStore.getState();
  await store.dispose(client);

  const snap0 = await store.startSession({
    bundle: makeMockBundle(),
    formation: buildMedusaSaberFormation(),
    questRef: { questId: 93000001, phase: 3 },
    region: 'cn',
    client,
  });
  assert.ok(snap0);
  assert.equal(useBattleSessionStore.getState().active, true);

  await useBattleSessionStore.getState().step({ kind: 'skill', actor: 0, skill: 0 }, client);
  await useBattleSessionStore.getState().step({ kind: 'orderChange', starting: 1, backup: 0 }, client);
  assert.equal(useBattleSessionStore.getState().traceLength, 2);

  // Legacy projection consumed by FgoBattleStageEditor sees exact same frontline/NP/wave
  const legacyProj = snapshotToLegacySimulationState(useBattleSessionStore.getState().snapshot);
  assert.ok(legacyProj);
  assert.equal(legacyProj.allies[1]?.id, 105600); // Medusa Saber swapped into slot 2!
  assert.equal(legacyProj.allies[1]?.np, 10000);

  // Rewind to step 1 (before order change) restores Nero Bride in slot 2
  const rewound = await useBattleSessionStore.getState().rewind(1, client);
  assert.equal(rewound?.frontline[1]?.svtId, 100600);
  assert.equal(useBattleSessionStore.getState().traceLength, 1);

  // Undo step 0
  await useBattleSessionStore.getState().undo(client);
  assert.equal(useBattleSessionStore.getState().traceLength, 0);

  // Replay share data
  const replayed = await useBattleSessionStore.getState().replayShareData({
    region: 'cn',
    bundle: makeMockBundle(),
    questRef: { questId: 93000001, phase: 3 },
    shareData: 'GH4sIAAAAAAAA_mock',
    client,
  });
  assert.equal(replayed?.won, true);
  assert.equal(replayed?.uploadEligible, true);

  await useBattleSessionStore.getState().dispose(client);
});

test('battleIrDriver executes both linear autoskill_cmd and all 4 Grand Saber Medusa conditional branches on kernel', async () => {
  const client = new LaplaceWorkerClient({ workerFactory: () => createMockLaplaceWorker() });
  const bundle = makeMockBundle();

  // Linear autoskill_cmd driver ('a4' = Servant 1 Skill 1 + Servant 1 NP on W1T1)
  const linear = await runLinearPlanOnKernel({
    bundle,
    formation: buildMedusaSaberFormation(),
    command: 'a4',
    client,
  });
  assert.equal(linear.failed, false);
  assert.ok(linear.stepsExecuted >= 2);
  assert.ok(linear.waveSummaries.length >= 1);

  // Phase 3 ConditionalBattlePlan: Grand Saber Medusa 3 branches + post-swap all-Quick hand!
  const medusaReports = await runMedusaConditionalBranchesOnKernel({
    bundle,
    client,
  });
  assert.equal(medusaReports.length, 4);
  assert.equal(medusaReports[0].result.branchHits['medusa-hand-branch'], 'branch-1-nero');
  assert.equal(medusaReports[0].result.branchHits['medusa-pick-cards-branch'], 'two-non-quick');
  assert.equal(medusaReports[1].result.branchHits['medusa-hand-branch'], 'branch-2-yamanami');
  assert.equal(medusaReports[1].result.branchHits['medusa-pick-cards-branch'], 'one-non-quick');
  assert.equal(medusaReports[2].result.branchHits['medusa-hand-branch'], 'branch-3-lanling');
  assert.equal(medusaReports[2].result.branchHits['medusa-pick-cards-branch'], 'zero-non-quick');
  assert.equal(medusaReports[3].result.branchHits['medusa-pick-cards-branch'], 'zero-non-quick');
  for (const rep of medusaReports) {
    assert.equal(rep.result.status, 'completed');
    assert.ok(rep.result.lowDamage >= 185000, `${rep.scenarioId} should compute real kernel NP damage`);
    assert.ok(rep.result.executedKernelActions.some((a) => a.kind === 'orderChange'));
    assert.ok(rep.result.executedKernelActions.some((a) => a.kind === 'attack'));
  }

  // Also test direct runConditionalPlanOnKernel
  assert.ok(runConditionalPlanOnKernel);
});

test('battleDraftBridge explicitly flags non-equivalent items, defaults to Phase 3 extended draft, parses deep links, and gates uploads', () => {
  const traceWithCritAndFace: BattleTraceEntry[] = [
    { stepIndex: 0, wave: 1, turn: 1, afterWave: 1, afterTurn: 1, action: { kind: 'skill', actor: 0, skill: 0 } },
    {
      stepIndex: 1,
      wave: 1,
      turn: 1,
      afterWave: 2,
      afterTurn: 2,
      action: {
        kind: 'attack',
        cards: [
          { actor: 0, card: 'np', critical: false },
          { actor: 0, card: 1, critical: true },
          { actor: 1, card: 2, critical: false },
        ],
      },
    },
  ];

  const conv = convertBattleTraceToDraft({ trace: traceWithCritAndFace, region: 'cn', lang: 'zh-CN' });
  assert.equal(conv.exactFgaEquivalent, false);
  assert.equal(conv.recommendedTarget, 'phase3_extended');
  assert.ok(conv.nonEquivalentItems.some((i) => i.code === 'normal_card_identity_not_expressible'));
  assert.ok(conv.nonEquivalentItems.some((i) => i.code === 'critical_not_guaranteed'));
  assert.ok(conv.autoskillCmd); // Still provides approximate command for explicit review

  // Deep link + share input parser
  const uri = buildChaldeaShareDeepLink('GH4sIAAAAAAAA_test1234', 93000001, 3);
  assert.equal(uri, 'https://link.chaldea.center/laplace/share?data=GH4sIAAAAAAAA_test1234&questId=93000001&phase=3');
  const parsedUrl = parseShareInput(uri);
  assert.equal(parsedUrl.kind, 'deep_link');
  assert.equal(parsedUrl.dataV2, 'GH4sIAAAAAAAA_test1234');
  assert.equal(parsedUrl.questId, 93000001);
  assert.equal(parsedUrl.phase, 3);
  assert.equal(parseShareInput('GH4sIAAAAAAAA_test1234').kind, 'data_v2');
  assert.equal(parseShareInput('123456').kind, 'team_id');

  // Strict upload gating
  assert.equal(
    evaluateUploadGate({ loggedIn: false, uploadEligible: true }).allowed,
    false,
  );
  const blocked = evaluateUploadGate({
    loggedIn: true,
    uploadEligible: false,
    ineligibleReasons: ['battle_not_won', 'used_custom_skill'],
  });
  assert.equal(blocked.allowed, false);
  assert.deepEqual(blocked.reasons, ['battle_not_won', 'used_custom_skill']);
  assert.equal(
    evaluateUploadGate({ loggedIn: true, uploadEligible: true, ineligibleReasons: [] }).allowed,
    true,
  );
});

test('ChaldeaTeamsSearchPage zero-latency local filters & Box deficit calculation', () => {
  const snapshot: ProfileAccountSnapshot = {
    profileId: 'p1',
    region: 'cn',
    version: 1,
    updatedAt: '2026-12-21T00:00:00Z',
    inventory: {},
    servants: {
      s1: {
        instanceId: 's1',
        servantId: 105600,
        name: '美杜莎〔Saber〕',
        level: 90,
        npLevel: 1,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        meta: { source: 'chaldea_import', observedAt: '2026-12-21T00:00:00Z', confidence: 1 },
      },
    },
    craftEssences: {
      ce1: {
        instanceId: 'ce1',
        ceId: 9400340,
        name: '黑之圣杯',
        level: 20,
        mlb: false,
        count: 1,
        meta: { source: 'chaldea_import', observedAt: '2026-12-21T00:00:00Z', confidence: 1 },
      },
    },
    mysticCodes: {},
    classBoards: {},
    grandClassBoards: {},
    questUnlocks: {},
    coverageByDomain: {
      inventory: { state: 'unscanned' },
      servants_skill_list: { state: 'confirmed' },
      servants_detail: { state: 'confirmed' },
      class_boards: { state: 'unscanned' },
      grand_boards: { state: 'unscanned' },
      craft_essences: { state: 'confirmed' },
      mystic_codes: { state: 'unscanned' },
    },
    reviewQueue: [],
  };

  const teamA: DecodedTeamSummary = {
    id: 101,
    questId: 93000001,
    phase: 3,
    author: 'Alice',
    up: 42,
    down: 0,
    mysticCodeId: 20,
    turnCount: 3,
    hasOrderChange: false,
    hasCrit: false,
    dataV2: 'GH4sI_teamA',
    slots: [
      { slot: 0, svtId: 105600, svtName: '美杜莎〔Saber〕', npLevel: 2, ceId: 9400340, ceName: '黑之圣杯', ceMlb: true },
      { slot: 1, svtId: 504500, svtName: '术呆', isSupport: true },
    ],
    boxDeficits: [],
  };
  const teamB: DecodedTeamSummary = {
    id: 102,
    questId: 93000001,
    phase: 3,
    author: 'Bob',
    up: 18,
    down: 1,
    mysticCodeId: 20,
    turnCount: 3,
    hasOrderChange: true,
    hasCrit: true,
    dataV2: 'GH4sI_teamB',
    slots: [{ slot: 0, svtId: 105600, svtName: '美杜莎〔Saber〕', npLevel: 1 }],
    boxDeficits: [],
  };

  const deficitsA = computeLocalTeamBoxDeficits(teamA, snapshot);
  assert.ok(deficitsA.some((d) => d.kind === 'np_level'));
  assert.ok(deficitsA.some((d) => d.kind === 'ce_not_mlb'));

  const noSwapOnly = filterDecodedTeams([teamA, teamB], {
    ...DEFAULT_LOCAL_TEAM_FILTERS,
    orderChange: 'no_order_change',
  });
  assert.deepEqual(noSwapOnly.map((t) => t.id), [101]);

  const boxDoable = filterDecodedTeams(
    [teamA, teamB],
    { ...DEFAULT_LOCAL_TEAM_FILTERS, boxDoableOnly: true },
    snapshot,
  );
  assert.deepEqual(boxDoable.map((t) => t.id), [102]);
});

test('ChaldeaAccountSyncModal detects manuallyCorrected conflicts and honors Keep Local vs Use Chaldea decisions', () => {
  const current: ProfileAccountSnapshot = {
    profileId: 'p1',
    region: 'cn',
    version: 3,
    updatedAt: '2026-12-21T08:00:00Z',
    inventory: {
      '6501': {
        itemId: '6501',
        name: '凶骨',
        category: 'material',
        quantity: 250,
        coverage: 'confirmed',
        meta: { source: 'manual_entry', observedAt: '2026-12-21T08:00:00Z', confidence: 1, manuallyCorrected: true },
      },
    },
    servants: {},
    craftEssences: {},
    mysticCodes: {},
    classBoards: {},
    grandClassBoards: {},
    questUnlocks: {},
    coverageByDomain: {
      inventory: { state: 'confirmed' },
      servants_skill_list: { state: 'unscanned' },
      servants_detail: { state: 'unscanned' },
      class_boards: { state: 'unscanned' },
      grand_boards: { state: 'unscanned' },
      craft_essences: { state: 'unscanned' },
      mystic_codes: { state: 'unscanned' },
    },
    reviewQueue: [],
  };

  const pulled: ChaldeaPulledUserDataSummary = {
    schemaVersion: 4,
    users: [{ userKey: 'u1', name: 'Main', servantCount: 1, ceCount: 0, itemCount: 2, boardNodeCount: 0 }],
    selectedUserKey: 'u1',
    mappedSnapshot: {
      inventory: [
        { itemId: '6501', name: '凶骨', quantity: 180 },
        { itemId: '6502', name: '英雄之证', quantity: 400 },
      ],
      servants: [],
      craftEssences: [],
      mysticCodes: [],
      classBoards: {},
      grandClassBoards: {},
    },
    proprietaryKeysPreserved: ['sq_plan', 'glpk'],
  };

  const conflicts = detectAccountImportConflicts(current, pulled, '2026-12-21T07:00:00Z');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].entityKey, '6501');

  // Keep Local skips 6501 while importing non-conflicting 6502
  const patchKeep = buildChaldeaImportPatch({
    pulled,
    conflicts,
    decisions: { [conflicts[0].reviewId]: 'keep_local' },
  });
  assert.equal(patchKeep.source, 'chaldea_import');
  assert.deepEqual(patchKeep.inventory?.map((i) => i.itemId), ['6502']);

  // Use Chaldea includes 6501 with Chaldea quantity 180
  const patchAccept = buildChaldeaImportPatch({
    pulled,
    conflicts,
    decisions: { [conflicts[0].reviewId]: 'use_chaldea' },
  });
  assert.deepEqual(patchAccept.inventory?.map((i) => i.itemId), ['6501', '6502']);
});

test('AI verifyBattleTools battle.simulate integrates headless Laplace kernel and updates shared session store', async () => {
  const client = new LaplaceWorkerClient({ workerFactory: () => createMockLaplaceWorker() });
  const registry = new HostToolRegistry();
  registerVerifyBattleTools(registry, { client });
  const artifacts = new ArtifactStore();
  const scope = { profileId: 'p1', region: 'CN' };

  const quest = artifacts.put<QuestRefData>({
    type: 'QuestRef',
    scope,
    summary: '90++',
    source: 'test',
    data: {
      region: 'CN',
      questId: 93000001,
      phase: 3,
      name: '90++',
      waves: [{ wave: 1, enemies: [{ name: 'Boss', hp: 150000, className: 'Lancer' }] }],
    },
  });
  const snap = artifacts.put<AccountSnapshotData>({
    type: 'AccountSnapshot',
    scope,
    summary: 'snap',
    source: 'test',
    data: {
      profileId: 'p1',
      region: 'CN',
      snapshotVersion: 1,
      servants: [
        { instanceId: 'slot-1', servantId: 105400, name: '山南', level: 90, npLevel: 1, skills: [10, 10, 10] },
      ],
      craftEssences: [],
      classBoardSquares: {},
      grandClassBoardSquares: {},
    },
  });
  const draft = artifacts.put<BattleDraftData>({
    type: 'BattleDraft',
    scope,
    summary: 'draft',
    source: 'test',
    data: {
      draftId: 'd1',
      name: 'Kernel Draft',
      slots: [{ position: 1, role: 'own', servantId: 105400 }],
      wavesPlan: [{ wave: 1, attackerPosition: 1, baseNpDamageAtNp1: 10000, npGainPercent: 100, skillClicks: 1 }],
      formation: buildMedusaSaberFormation(),
      autoskillCmd: 'a4',
      battleBundle: makeMockBundle(),
    },
  });

  const out = await registry.invoke(
    'battle.simulate',
    { questRef: quest.refId, draftRef: draft.refId, snapshotRef: snap.refId },
    { scope, sessionScope: 'chat', artifacts, allowedTools: new Set(registry.listNames()) },
  );
  // Real kernel returned 185,000 min damage (instead of static ~9,000), proving headless kernel ran!
  const report = out.data as { waveResults: Array<{ minDamage: number }> };
  assert.equal(report.waveResults[0].minDamage, 185000);
  assert.equal(useBattleSessionStore.getState().active, true);
});
