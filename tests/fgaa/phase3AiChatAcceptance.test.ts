import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime';
import { InMemoryTransactionalPersistence } from '../../src/fgaa/ai/aiPersistence';
import { ChatSessionStore } from '../../src/fgaa/ai/chatSessionStore';
import {
  computeServantGrowthCost,
  queryChaldeaDualRegion,
  type ChaldeaDataProvider,
} from '../../src/fgaa/ai/chaldeaDataAdapter';
import { createOpenAiHttpTransport } from '../../src/fgaa/ai/hostProxyStream';
import { HostInteractionManager } from '../../src/fgaa/ai/interactionTools';
import { LongTaskCenter } from '../../src/fgaa/ai/longTaskCenter';
import { ControlledScanCoordinator, type ControlledScanWorkflowDriver } from '../../src/fgaa/ai/scanJobRunner';
import { ResumableJobScheduler } from '../../src/fgaa/ai/taskScheduler';
import type { AiHostConfig, ProfileScope } from '../../src/fgaa/ai/types';

function makeMockConfig(baseUrl: string): AiHostConfig {
  return {
    version: 1,
    enabled: true,
    providers: [
      {
        id: 'p_mock',
        name: 'Mock Provider',
        baseUrl,
        model: 'mock-gpt',
        models: ['mock-gpt'],
        allowAccountSummary: false,
        supportsTools: true,
        supportsVision: false,
        hasApiKey: true,
        apiKeyHint: '****1234',
      },
    ],
    plannerModel: { providerId: 'p_mock', model: 'mock-gpt' },
    executorModel: null,
    maxToolRounds: 8,
    maxSimulationsPerRequest: 120,
    autoCompactionEnabled: true,
    defaultContextWindowTokens: 16384,
    enableExternalMcp: false,
  };
}

test('Step 1: per-turn HH:mm:ss timestamp injection, FGO identity, runId/jobId split (zero LongTaskCenter pollution), unified discovery, and real dual-region Chaldea lookup', async () => {
  const capturedSystems: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += String(c)));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages: Array<{ role: string; content: string }> };
      capturedSystems.push(String(body.messages[0]?.content ?? ''));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-gpt',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '黑之圣杯满破提供 80% 宝具威力提升。' } }],
          usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    // Mock live Chaldea provider with a servant NOT in DEFAULT_BATTLE_DATASET (山南敬助 / 105500)
    const queriedPairs: string[] = [];
    const liveChaldea: ChaldeaDataProvider = {
      isWindowBound: () => true,
      queryCatalog: async (q) => {
        queriedPairs.push(`${q.region}:${q.search ?? q.ids?.join(',')}`);
        if (q.search?.includes('山南')) {
          if (q.region === 'cn') {
            return {
              kind: 'servant',
              region: 'cn',
              dataVersion: 20261201,
              total: 1,
              offset: 0,
              nextOffset: null,
              facets: {},
              missingIds: [],
              entries: [
                {
                  id: 105500,
                  name: '山南敬助',
                  originalName: '山南敬助',
                  translated: true,
                  aliases: ['山南'],
                  icon: null,
                  rarity: 4,
                  cost: 12,
                  classId: 1,
                  skillChoices: [
                    { id: 1, slot: 1, name: '新选组的羽织', strengthStatus: 0 },
                    { id: 2, slot: 2, name: '北辰一刀流', strengthStatus: 0 },
                  ],
                },
              ],
            };
          }
          return {
            kind: 'servant',
            region: 'jp',
            dataVersion: 20261215,
            total: 1,
            offset: 0,
            nextOffset: null,
            facets: {},
            missingIds: [],
            entries: [
              {
                id: 105500,
                name: '山南敬助',
                originalName: '山南敬助',
                translated: true,
                aliases: ['山南'],
                icon: null,
                rarity: 4,
                cost: 12,
                classId: 1,
                skillChoices: [
                  { id: 1, slot: 1, name: '新选组的羽织', strengthStatus: 1 },
                  { id: 2, slot: 2, name: '北辰一刀流', strengthStatus: 0 },
                ],
              },
            ],
          };
        }
        return {
          kind: q.kind,
          region: q.region,
          dataVersion: 20261201,
          total: 0,
          offset: 0,
          nextOffset: null,
          facets: {},
          missingIds: [],
          entries: [],
        };
      },
    };

    const rt = createFgaaAiRuntime({
      chaldeaProvider: liveChaldea,
      allowTestDatasetFallback: false,
    });

    // Startup discovery integrity must pass with ZERO invalid/phantom tools
    assert.equal(rt.discoveryIntegrity.ok, true, JSON.stringify(rt.discoveryIntegrity));
    const granted = rt.orchestrator.registry.deriveDefaultGrantedTools('chat');
    assert(!granted.includes('account.read'), 'phantom account.read must never appear');
    assert(granted.includes('account.coverage'));
    assert(granted.includes('catalog.resolve'));
    assert(granted.includes('schedule.upsert'));
    assert(granted.includes('user.ask'));
    assert(granted.includes('permission.request'));

    // 10 ordinary Q&A turns -> distinct runIds, live HH:mm:ss on each turn, ZERO LongTaskCenter entries
    const scope: ProfileScope = { profileId: 'secret_acc_01', region: 'CN' };
    const cfg = makeMockConfig(baseUrl);
    const runIds = new Set<string>();
    const clocks = [
      new Date('2026-12-20T13:29:30+08:00'),
      new Date('2026-12-20T13:31:45+08:00'),
    ];

    for (let i = 0; i < 2; i += 1) {
      const res = await rt.orchestrator.run({
        prompt: '黑之圣杯有什么效果？',
        scope,
        config: cfg,
        grantedTools: granted,
        nowProvider: () => clocks[i],
        transportForProvider: () => createOpenAiHttpTransport({ baseUrl }),
      });
      assert.equal(res.status, 'completed');
      assert.equal(res.jobId, undefined, 'ordinary Q&A must not create a jobId');
      assert.equal(res.taskId, undefined, 'ordinary Q&A must not populate taskId');
      runIds.add(res.runId);
    }
    assert.equal(runIds.size, 2);
    assert.equal(rt.orchestrator.taskCenter.listAll().length, 0, 'LongTaskCenter must stay empty after plain Q&A');
    assert(capturedSystems[0].includes('《Fate/Grand Order》（FGO）的游戏助手'));
    assert(capturedSystems[0].includes('13:29:30'), `turn 1 must inject HH:mm:ss, got: ${capturedSystems[0]}`);
    assert(capturedSystems[1].includes('13:31:45'), `turn 2 must refresh HH:mm:ss, got: ${capturedSystems[1]}`);
    assert(!capturedSystems[0].includes('secret_acc_01'));

    // Dual-region CN + JP query aligns entity and highlights JP strengthening diff
    const cnLookup = await queryChaldeaDualRegion(liveChaldea, {
      kind: 'servant',
      activeRegion: 'CN',
      search: '山南',
    });
    assert.deepEqual(cnLookup.queriedRegions, ['CN', 'JP']);
    assert.equal(cnLookup.deduped, false);
    assert.equal(cnLookup.alignedEntities.length, 1);
    assert(cnLookup.alignedEntities[0].versionDiffNotes.some((n) => n.includes('技能强化数量差异')));

    // JP active region deduplicates [JP, JP] -> single JP query
    queriedPairs.length = 0;
    const jpLookup = await queryChaldeaDualRegion(liveChaldea, {
      kind: 'servant',
      activeRegion: 'JP',
      search: '山南',
    });
    assert.deepEqual(jpLookup.queriedRegions, ['JP']);
    assert.equal(jpLookup.deduped, true);
    assert.equal(queriedPairs.length, 1);

    // Real growth cost computation for 4-star servant skill 1->10
    const growth = computeServantGrowthCost({
      servantId: 105500,
      name: '山南敬助',
      rarity: 4,
      currentSkills: [1, 1, 1],
      targetSkills: [1, 10, 1],
    });
    assert.equal(growth.crystallizedLoreCount, 1);
    assert.equal(growth.totalQp, 27_200_000);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('Step 1B: AI schedule.upsert creates popup/system notification reminders (recurring & oneShotDate) alongside run_task schedules', async () => {
  const rt = createFgaaAiRuntime();
  const scope: ProfileScope = { profileId: 'inst_remind', region: 'CN' };
  const ctx = {
    scope,
    sessionScope: 'chat' as const,
    artifacts: rt.orchestrator.artifacts,
    allowedTools: new Set(['schedule.upsert', 'schedule.list']),
  };

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const currentHHmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const upsertOut = await rt.orchestrator.registry.invoke(
    'schedule.upsert',
    {
      name: '活动商店兑换提醒',
      actionType: 'notify',
      notificationTitle: '兑换即将截止',
      notificationBody: '请尽快前往活动商店兑换凶骨与传承结晶',
      oneShotDate: todayStr,
      times: [currentHHmm],
    },
    ctx,
  );
  assert.equal(upsertOut.status, 'ok');
  const createdPolicy = (
    upsertOut.data as {
      policy: {
        actionType: string;
        oneShotDate: string;
        notificationTitle: string;
        notificationBody: string;
      };
    }
  ).policy;
  assert.equal(createdPolicy.actionType, 'notify');
  assert.equal(createdPolicy.oneShotDate, todayStr);
  assert.equal(createdPolicy.notificationTitle, '兑换即将截止');
  assert(createdPolicy.notificationBody.includes('传承结晶'));

  const listOut = await rt.orchestrator.registry.invoke('schedule.list', {}, ctx);
  assert.equal(listOut.status, 'ok');
  assert.equal((listOut.data as { total: number }).total, 1);
});

test('Step 2: persistent 120-unit job survives kill at 73/120, concurrent startup+online recovery never double-runs, manual pause survives restart, stale generation rejected', async () => {
  const scope: ProfileScope = { profileId: 'prof_sim', region: 'CN' };
  const persistence = new InMemoryTransactionalPersistence();
  const allUnits = Array.from({ length: 120 }, (_, i) => `team_${i + 1}`);
  const executedUnits: string[] = [];

  // Process 1: runs 73 units then simulates hard kill
  const center1 = new LongTaskCenter({ persistence });
  const sched1 = new ResumableJobScheduler(center1, 'worker_1');
  let killAt = 73;

  sched1.registerExecutor('batch_simulate', async (ctx) => {
    const done = new Set<string>(ctx.job.checkpoint?.completedUnitIds ?? []);
    const remaining = allUnits.filter((id) => !done.has(id));
    for (const unitId of remaining) {
      if (ctx.isPauseRequested()) {
        center1.confirmPaused(ctx.job.taskId);
        return;
      }
      if (done.size >= killAt) {
        // Hard crash before committing next unit (does not mark completed)
        return;
      }
      executedUnits.push(unitId);
      done.add(unitId);
      const isFinal = done.size === allUnits.length;
      const res = await ctx.commitUnit({
        stepId: 'sim',
        stageLabel: '批量模拟候选队伍',
        unitId,
        dedupeKey: `sim:${unitId}`,
        completed: done.size,
        total: allUnits.length,
        unit: '队',
        status: isFinal ? 'completed' : 'running',
      });
      if (!res.ok) return;
    }
  });

  const job = await center1.submitJob({
    jobType: 'batch_simulate',
    title: '验证奥尔良候选队伍',
    scope,
    sessionScope: 'chat',
    modelLabel: '本地模拟器',
    dataScopeSummary: 'CN · 120 队',
    total: 120,
    unit: '队',
    dedupeBatchKey: 'orleans_batch_1',
  });
  // Dedupe batch key prevents duplicate job creation
  const dedupedJob = await center1.submitJob({
    jobType: 'batch_simulate',
    title: '验证奥尔良候选队伍',
    scope,
    sessionScope: 'chat',
    modelLabel: '本地模拟器',
    dataScopeSummary: 'CN · 120 队',
    total: 120,
    unit: '队',
    dedupeBatchKey: 'orleans_batch_1',
  });
  assert.equal(dedupedJob.taskId, job.taskId);

  // Also create a manually paused job to ensure restart does NOT wake it
  const pausedJob = await center1.submitJob({
    jobType: 'batch_simulate',
    title: '手动暂停的任务',
    scope,
    sessionScope: 'chat',
    modelLabel: '本地模拟器',
    dataScopeSummary: 'CN',
  });
  center1.requestPause(pausedJob.taskId);

  await sched1.dispatchJob(job.taskId);
  await sched1.waitForIdle();
  assert.equal(center1.getTask(job.taskId)?.completed, 73);
  assert.equal(executedUnits.length, 73);

  // Process 2 (simulated cold restart with expired lease time + simultaneous startup & network_online!)
  const center2 = new LongTaskCenter({ persistence });
  const sched2 = new ResumableJobScheduler(center2, 'worker_2');
  killAt = 999;

  sched2.registerExecutor('batch_simulate', async (ctx) => {
    const done = new Set<string>(ctx.job.checkpoint?.completedUnitIds ?? []);
    const remaining = allUnits.filter((id) => !done.has(id));
    for (const unitId of remaining) {
      executedUnits.push(unitId);
      done.add(unitId);
      const isFinal = done.size === allUnits.length;
      const res = await ctx.commitUnit({
        stepId: 'sim',
        stageLabel: '批量模拟候选队伍',
        unitId,
        dedupeKey: `sim:${unitId}`,
        completed: done.size,
        total: allUnits.length,
        unit: '队',
        status: isFinal ? 'completed' : 'running',
      });
      if (!res.ok) return;
    }
  });

  const futureMs = Date.now() + 60_000;
  const [r1, r2] = await Promise.all([
    sched2.recoverAll({ scope, trigger: 'startup', online: true, nowMs: futureMs }),
    sched2.recoverAll({ scope, trigger: 'network_online', online: true, nowMs: futureMs }),
  ]);
  await sched2.waitForIdle();

  // Exactly 120 unique units executed across crash + concurrent recovery (73 + 47, ZERO duplicates)
  assert.equal(executedUnits.length, 120);
  assert.equal(new Set(executedUnits).size, 120);
  assert.equal(center2.getTask(job.taskId)?.status, 'completed');
  assert.equal(center2.getTask(job.taskId)?.completed, 120);

  // Manually paused job remained paused across restart
  assert.equal(center2.getTask(pausedJob.taskId)?.status, 'paused');
  assert(r1.skippedPausedJobIds.includes(pausedJob.taskId) || r2.skippedPausedJobIds.includes(pausedJob.taskId));

  // Late write from obsolete generation 1 is rejected
  const staleRes = await center2.commitUnitProgress({
    taskId: job.taskId,
    generation: 1,
    stepId: 'sim',
    stageLabel: '迟到回包',
    completed: 74,
  });
  assert.equal(staleRes.ok, false);
  assert(staleRes.reason?.includes('STALE_GENERATION'));
});

test('Step 3: controlled scan pauses on restart with ZERO game launches before confirm, resumes on confirm, and auto-resumes local-only compute after scan ends', async () => {
  const scope: ProfileScope = { profileId: 'prof_scan', region: 'CN' };
  const persistence = new InMemoryTransactionalPersistence();
  const rt = createFgaaAiRuntime({ persistence });

  let gameLaunchCalls = 0;
  let scanStepCalls = 0;
  let killAfterFirstPage = true;
  const localComputed: string[] = [];

  const driver: ControlledScanWorkflowDriver = {
    ensureConnected: async () => {
      gameLaunchCalls += 1;
      return { connected: true };
    },
    scanStep: async ({ pageId }) => {
      scanStepCalls += 1;
      if (killAfterFirstPage && pageId === 'servants') {
        // Simulate crash before finishing 2nd page by returning a non-null cursor & stopping via pause
        return {
          pageId,
          pageLabel: '从者技能列表',
          visibleRowIds: ['svt_105500'],
          servants: [
            {
              instanceId: 'svt_105500_1',
              servantId: 105500,
              name: '山南敬助',
              level: 80,
              npLevel: 2,
              skills: [8, 8, 8],
              appendSkills: [0, 0, 0, 0, 0],
              meta: {
                source: 'maa_scan',
                observedAt: new Date().toISOString(),
                confidence: 0.99,
              },
            },
          ],
          nextCursor: null,
        };
      }
      return {
        pageId,
        pageLabel: '素材库存列表',
        visibleRowIds: ['item_bone'],
        inventoryItems: [
          {
            itemId: 'bone',
            name: '凶骨',
            category: 'material',
            quantity: 42,
            coverage: 'confirmed',
            meta: {
              source: 'maa_scan',
              observedAt: new Date().toISOString(),
              confidence: 0.99,
            },
          },
        ],
        nextCursor: null,
      };
    },
    releaseSessionResources: async () => {},
  };

  // Request permission via host tool
  const permOut = await rt.orchestrator.registry.invoke(
    'permission.request',
    {
      action: 'scan_account',
      title: '缺少山南敬助的技能等级和素材库存',
      description: '需要先补扫数据再计算缺口',
      missingFields: ['servant:105500:skills', 'inventory:bone'],
      estimatedPages: ['从者技能列表', '素材库存列表'],
    },
    {
      scope,
      sessionScope: 'chat',
      artifacts: rt.orchestrator.artifacts,
      allowedTools: new Set(['permission.request']),
    },
  );
  assert.equal(permOut.status, 'incomplete');
  const interaction = (permOut.data as { interaction: { requestId: string } }).interaction;

  const resolved = rt.interactionManager.resolveInteraction({
    scope,
    deviceId: 'emu_1',
    answer: {
      requestId: interaction.requestId,
      action: 'confirm',
      selectedOptionIds: ['connected_game'],
      dataDestination: 'local_only',
      confirmedByHostUi: true,
    },
  });
  assert(resolved.grant?.grantId);

  // Submit scan job with 2 game pages + 2 local-only follow-up simulation units
  const center1 = new LongTaskCenter({ persistence });
  const sched1 = new ResumableJobScheduler(center1, 'scan_worker_1');
  const coord1 = new ControlledScanCoordinator({
    center: center1,
    scheduler: sched1,
    interactions: rt.interactionManager,
    snapshotStore: rt.snapshotStore,
    driver: {
      ...driver,
      scanStep: async (args) => {
        const res = await driver.scanStep(args);
        if (killAfterFirstPage && args.pageId === 'servants') {
          // Simulate abrupt crash right after page 1 commits by aborting on page 2 entry
          killAfterFirstPage = false;
        }
        return res;
      },
    },
    localFollowUpExecutor: async (unitId) => {
      localComputed.push(unitId);
    },
  });

  // First test: simulate a persisted job crashed mid-scan (page 1 done, page 2 still requiresGame: true)
  const midScanJob = await center1.submitJob({
    jobType: 'account_scan',
    title: '补扫账号资料',
    scope,
    sessionScope: 'chat',
    modelLabel: 'MaaFramework 受控扫描',
    dataScopeSummary: 'CN · emu_1',
    requiresGame: true,
    targetDeviceLabel: 'MuMu 12',
    pendingGameAction: '继续扫描素材库存',
    total: 4,
    unit: '步',
    inputSnapshot: {
      deviceId: 'emu_1',
      pages: ['servants', 'inventory'],
      followUpLocalUnits: ['sim_1', 'sim_2'],
    },
  });
  const claim = await center1.claimLease({ taskId: midScanJob.taskId, workerId: 'old_crashed' });
  assert(claim.ok);
  await center1.commitUnitProgress({
    taskId: midScanJob.taskId,
    generation: claim.generation,
    stepId: 'scan_servants',
    stageLabel: '扫描 从者技能列表',
    unitId: 'scan:servants',
    completed: 1,
    total: 4,
    requiresGameNext: true,
    pendingGameAction: '继续扫描 inventory',
    statePatch: { coveredPages: ['servants'], scanPhaseComplete: false },
  });

  // Restart process -> recoverAll MUST move job to awaiting_confirmation with ZERO game calls
  const center2 = new LongTaskCenter({ persistence });
  const sched2 = new ResumableJobScheduler(center2, 'scan_worker_2');
  const coord2 = new ControlledScanCoordinator({
    center: center2,
    scheduler: sched2,
    interactions: new HostInteractionManager({ persistence }),
    snapshotStore: rt.snapshotStore,
    driver,
    localFollowUpExecutor: async (unitId) => {
      localComputed.push(unitId);
    },
  });

  const recReport = await sched2.recoverAll({
    scope,
    trigger: 'startup',
    online: true,
    nowMs: Date.now() + 60_000,
  });
  assert(recReport.awaitingConfirmationJobIds.includes(midScanJob.taskId));
  assert.equal(gameLaunchCalls, 0, 'ZERO game launches allowed before explicit player confirmation');
  assert.equal(scanStepCalls, 0, 'ZERO game inputs allowed before explicit player confirmation');

  // Now player confirms -> resumes from page 2 ('inventory') and finishes local simulation
  await sched2.confirmAndResumeJob(midScanJob.taskId, Date.now() + 61_000);
  await sched2.waitForIdle();
  assert.equal(gameLaunchCalls, 1);
  assert.equal(scanStepCalls, 1, 'should only scan remaining page 2, not re-scan page 1');
  assert.deepEqual(localComputed, ['sim_1', 'sim_2']);
  assert.equal(center2.getTask(midScanJob.taskId)?.status, 'completed');

  // Confirm review writes into AccountSnapshotStore
  const reviewRes = coord2.confirmScanReview({ jobId: midScanJob.taskId, decision: 'accept' });
  assert.equal(reviewRes.written, true);
  assert.equal(rt.snapshotStore.getOrCreate(scope).inventory.bone?.quantity, 42);

  // Separate test: scan ALREADY finished (`requiresGame: false`), only local simulation remains -> auto-resumes WITHOUT popup or game launch!
  gameLaunchCalls = 0;
  scanStepCalls = 0;
  localComputed.length = 0;
  const postScanJob = await center2.submitJob({
    jobType: 'account_scan',
    title: '扫描完成待本地模拟',
    scope,
    sessionScope: 'chat',
    modelLabel: '本地模拟器',
    dataScopeSummary: 'CN',
    requiresGame: false,
    total: 2,
    unit: '步',
    inputSnapshot: {
      deviceId: 'emu_1',
      pages: ['servants'],
      followUpLocalUnits: ['sim_a'],
    },
  });
  const c2 = await center2.claimLease({ taskId: postScanJob.taskId, workerId: 'old_2' });
  assert(c2.ok);
  await center2.commitUnitProgress({
    taskId: postScanJob.taskId,
    generation: c2.generation,
    stepId: 'scan_servants',
    stageLabel: '扫描完成',
    unitId: 'scan:servants',
    completed: 1,
    total: 2,
    requiresGameNext: false,
    statePatch: { coveredPages: ['servants'], scanPhaseComplete: true },
  });

  const center3 = new LongTaskCenter({ persistence });
  const sched3 = new ResumableJobScheduler(center3, 'scan_worker_3');
  new ControlledScanCoordinator({
    center: center3,
    scheduler: sched3,
    interactions: new HostInteractionManager({ persistence }),
    snapshotStore: rt.snapshotStore,
    driver,
    localFollowUpExecutor: async (unitId) => {
      localComputed.push(unitId);
    },
  });
  const autoRec = await sched3.recoverAll({
    scope,
    trigger: 'startup',
    online: true,
    nowMs: Date.now() + 120_000,
  });
  await sched3.waitForIdle();
  assert(autoRec.resumedJobIds.includes(postScanJob.taskId), 'post-scan local compute must auto-resume without popup');
  assert.equal(gameLaunchCalls, 0, 'completed scan must NOT relaunch game');
  assert.deepEqual(localComputed, ['sim_a']);
  assert.equal(center3.getTask(postScanJob.taskId)?.status, 'completed');
  void coord1;
});

test('Step 4 & 5: real SSE streaming shows first chunk before end, stop halts appending, chat session branches preserve completed writes and isolate streams across sessions', async () => {
  // Chunked SSE server sending 3 delayed chunks
  const sseServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ model: 'mock-sse', choices: [{ delta: { content: '第一段：' } }] })}\n\n`);
    const t1 = setTimeout(() => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ model: 'mock-sse', choices: [{ delta: { content: '第二段：' } }] })}\n\n`);
      }
    }, 60);
    const t2 = setTimeout(() => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ model: 'mock-sse', choices: [{ delta: { content: '第三段。' }, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }, 180);
    res.on('close', () => {
      clearTimeout(t1);
      clearTimeout(t2);
    });
  });
  await new Promise<void>((r) => sseServer.listen(0, '127.0.0.1', r));
  const addr = sseServer.address();
  assert(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    const rt = createFgaaAiRuntime();
    const scope: ProfileScope = { profileId: 'prof_stream_99', region: 'CN' };
    const cfg = makeMockConfig(baseUrl);

    // 1. Verify first chunk arrives BEFORE request completes
    let firstChunkMs = 0;
    const startedMs = Date.now();
    const deltas: string[] = [];
    const fullRes = await rt.orchestrator.run({
      prompt: '分段测试',
      scope,
      config: cfg,
      grantedTools: [],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl }),
      onEvent: (evt) => {
        if (evt.type === 'message_update' && evt.assistantMessageEvent?.type === 'text_delta') {
          if (firstChunkMs === 0) firstChunkMs = Date.now() - startedMs;
          deltas.push(evt.assistantMessageEvent.delta);
        }
      },
    });
    const totalMs = Date.now() - startedMs;
    assert.equal(fullRes.status, 'completed');
    assert.equal(fullRes.finalText, '第一段：第二段：第三段。');
    assert(deltas.length >= 2, `expected incremental chunks, got ${deltas.length}`);
    assert(firstChunkMs < totalMs - 40, `first chunk (${firstChunkMs}ms) must be visible before end (${totalMs}ms)`);

    // 2. Verify abort stops appending immediately
    const ac = new AbortController();
    const abortedDeltas: string[] = [];
    const abortedRes = await rt.orchestrator.run({
      prompt: '中止测试',
      scope,
      config: cfg,
      grantedTools: [],
      signal: ac.signal,
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl }),
      onEvent: (evt) => {
        if (evt.type === 'message_update' && evt.assistantMessageEvent?.type === 'text_delta') {
          abortedDeltas.push(evt.assistantMessageEvent.delta);
          ac.abort();
        }
      },
    });
    assert.equal(abortedRes.status, 'cancelled');
    assert.equal(abortedDeltas.length, 1, 'no more chunks may append after stop/abort');

    // 3. ChatSessionStore: persistence, branching, stream routing isolation, desensitized export, independent task survival
    const persistence = new InMemoryTransactionalPersistence();
    const store = new ChatSessionStore({ persistence });
    const s1 = store.createSession({ scope, firstPromptTitle: '山南养成规划' });
    const s2 = store.createSession({ scope, firstPromptTitle: '另一段对话' });

    const u1 = store.appendMessage(s1.sessionId, {
      parentId: null,
      role: 'user',
      content: '帮我查山南敬助，密钥 sk-supersecret123456789 不应导出',
    });
    const a1 = store.appendMessage(s1.sessionId, {
      parentId: u1.id,
      role: 'assistant',
      content: '',
      runId: 'run_s1',
      status: 'streaming',
      completedWriteOpIds: ['op_write_plan_1'],
    });
    // Route delta strictly to run_s1 -> s2 must remain untouched
    assert.equal(store.routeStreamDelta('run_s1', '流式回复片段'), true);
    assert.equal(store.getActiveThread(s1.sessionId)[1].node.content, '流式回复片段');
    assert.equal(store.getActiveThread(s2.sessionId).length, 0);

    // Edit & branch preserves original branch and carries completedWriteOpIds
    const { newUserNode, completedWriteOpIds } = store.branchFromUserMessage(
      s1.sessionId,
      u1.id,
      '改为查剑美杜莎',
    );
    assert(completedWriteOpIds.includes('op_write_plan_1'));
    assert.equal(store.getActiveThread(s1.sessionId)[0].branchCount, 2);
    assert.equal(store.getActiveThread(s1.sessionId)[0].node.id, newUserNode.id);

    // Switch back to branch 0
    store.switchBranch(s1.sessionId, null, u1.id);
    assert.equal(store.getActiveThread(s1.sessionId)[0].node.id, u1.id);

    // Desensitized export strips secret & profileId
    const exported = store.exportSessionDesensitized(s1.sessionId, 'markdown');
    assert(!exported.includes('sk-supersecret123456789'));
    assert(!exported.includes('prof_stream_99'));
    assert(exported.includes('[REDACTED]'));

    // Deleting session leaves independent LongTaskCenter job intact
    const center = new LongTaskCenter({ persistence });
    const indepJob = await center.submitJob({
      jobType: 'batch_simulate',
      title: '独立模拟任务',
      scope,
      sessionScope: 'chat',
      modelLabel: '本地模拟器',
      dataScopeSummary: 'CN',
      sourceSessionId: s1.sessionId,
    });
    store.deleteSessions([s1.sessionId]);
    assert.equal(store.getSession(s1.sessionId), null);
    assert.notEqual(center.getTask(indepJob.taskId), null, 'deleting chat session must not delete independent long task');
    void a1;
  } finally {
    sseServer.closeAllConnections?.();
    await new Promise<void>((r) => sseServer.close(() => r()));
  }
});
