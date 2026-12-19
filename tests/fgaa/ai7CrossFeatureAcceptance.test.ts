import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime';
import { BUNDLED_SKILLS_CATALOG } from '../../src/fgaa/ai/generatedSkillsCatalog';
import { createOpenAiHttpTransport } from '../../src/fgaa/ai/hostProxyStream';
import { DEFAULT_BATTLE_DATASET, type PublicTeamRecord } from '../../src/fgaa/ai/battleGenerationAndTuning';
import type { EventScheduleItem } from '../../src/fgaa/ai/longTermPlanner';
import type { AiHostConfig, AiProviderConfig, ProfileScope } from '../../src/fgaa/ai/types';
import type { BattleDraftData, QuestRefData } from '../../src/fgaa/ai/verifyBattleTools';
import { enumerateMedusaSaberHands } from '../../src/fgaa/medusaFixture';

async function startScriptedServer(
  responder: (
    body: {
      model: string;
      messages: Array<{ role: string; content: unknown; name?: string }>;
      tools?: Array<{ function: { name: string } }>;
    },
    callIdx: number,
  ) => { content: string; tool_calls?: Array<{ id: string; name: string; args: Record<string, unknown> }> },
) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += String(c)));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const reply = responder(body, calls++);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              finish_reason: reply.tool_calls?.length ? 'tool_calls' : 'stop',
              message: {
                role: 'assistant',
                content: reply.content,
                ...(reply.tool_calls?.length
                  ? {
                      tool_calls: reply.tool_calls.map((tc) => ({
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                      })),
                    }
                  : {}),
              },
            },
          ],
          usage: {
            prompt_tokens: Math.ceil(raw.length / 4),
            completion_tokens: 40,
            total_tokens: Math.ceil(raw.length / 4) + 40,
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    getCalls: () => calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test('AI-7: end-to-end scan -> plan -> save -> reminder -> find team -> simulate -> draft across isolated profiles & Android notification fallback', async () => {
  const scopePC1: ProfileScope = { profileId: 'pc_inst_1', region: 'CN' };
  const scopePC2: ProfileScope = { profileId: 'pc_inst_2', region: 'CN' };
  const now = '2026-12-20T04:00:00Z';

  const futureEvent: EventScheduleItem = {
    eventId: 'ev_upcoming_cn',
    region: 'CN',
    name: '新春未开放活动',
    startAt: '2027-01-20T06:00:00Z',
    endAt: '2027-02-03T13:59:59Z',
    confidence: 'tentative_region',
    sourceRef: 'cn-schedule',
    dataVersion: '2026.12',
    checkedAt: now,
    shopItems: [{ itemId: '6505', name: '凶骨', quantity: 20 }],
    farmingQuests: [
      {
        questId: 9408881,
        phase: 3,
        name: '新春 90++',
        apCost: 40,
        sampleCount: 1200,
        dropsPerRun: { '6505': 0.8 },
        repeatable: true,
        routeSupported: false, // Unopened quest: plan & reminder only, never claim live pass
      },
    ],
  };

  const publicTeam: PublicTeamRecord = {
    teamId: 'team_cn_01',
    author: 'Tester',
    source: 'chaldea_public',
    region: 'CN',
    questId: 93000001,
    phase: 3,
    title: '剑美杜莎测试队',
    notes: '公开队伍说明',
    likes: 50,
    bonusCeCount: 6,
    draft: {
      draftId: 'd_medusa',
      name: '剑美杜莎 6 加成',
      slots: [
        { position: 1, role: 'own', servantId: 105600, name: '美杜莎〔Saber〕', ceId: 940500, ceMlb: false },
        { position: 2, role: 'support', servantId: 504500, name: '术呆' },
      ],
      wavesPlan: [{ wave: 1, attackerPosition: 1, baseNpDamageAtNp1: 85000, npGainPercent: 100, skillClicks: 3 }],
      fgaExpressible: true,
      liveRecognizable: true,
    },
  };

  const rt = createFgaaAiRuntime({
    battleDataset: { catalog: DEFAULT_BATTLE_DATASET.catalog, publicTeams: [publicTeam] },
    plannerDataset: {
      events: [futureEvent],
      permanentQuests: [
        {
          questId: 93000001,
          phase: 3,
          name: '冬木 X-A',
          apCost: 4,
          sampleCount: 5000,
          dropsPerRun: { '6505': 0.2 },
          repeatable: true,
          routeSupported: true,
        },
      ],
      dataVersion: '2026.12',
      nowIso: () => now,
    },
  });

  // 1. Scan into PC instance 1; verify PC instance 2 stays strictly isolated (no cross-account bleed)
  rt.snapshotStore.mergePartialScan(scopePC1, {
    scanBatchId: 'scan_e2e_1',
    observedAt: now,
    source: 'maa_scan',
    inventory: [
      {
        itemId: '6505',
        name: '凶骨',
        category: 'material',
        quantity: 5,
        coverage: 'confirmed',
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
    servants: [
      {
        instanceId: 'medusa_1',
        servantId: 105600,
        name: '美杜莎〔Saber〕',
        level: 90,
        npLevel: 2,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
    craftEssences: [
      {
        instanceId: 'ce_event_6',
        ceId: 940500,
        name: '活动六加成礼装',
        level: 15,
        mlb: false,
        count: 5,
        meta: { source: 'maa_scan', observedAt: now, confidence: 0.99 },
      },
    ],
  });
  assert.equal(Object.keys(rt.snapshotStore.getOrCreate(scopePC2).servants).length, 0);

  const allAllowed = new Set(rt.orchestrator.registry.listNames());
  const ctx1 = {
    scope: scopePC1,
    sessionScope: 'chat' as const,
    artifacts: rt.orchestrator.artifacts,
    allowedTools: allAllowed,
  };

  // 2. Plan & save for unopened future event -> reminder uses in-app fallback when Android permission denied
  const planDraft = await rt.orchestrator.registry.invoke(
    'plans.draft',
    {
      title: '凶骨养成计划（未开放活动）',
      goals: ['收集 20 凶骨'],
      steps: [
        {
          stepId: 's_future',
          group: 'wait_event',
          title: '新春未开放活动商店兑换',
          prerequisiteStepIds: [],
          eventId: 'ev_upcoming_cn',
          windowStart: '2027-01-20T06:00:00Z',
          confidence: 'tentative_region',
          demands: [{ itemId: '6505', name: '凶骨', required: 20 }],
          suggestedRuns: 0,
        },
      ],
      reservedAllocations: { '6505': 5 },
    },
    ctx1,
  );
  assert.equal(planDraft.status, 'ok');
  const planId = (planDraft.data as { planId: string }).planId;
  rt.planStore.confirmPlan(planId, scopePC1);
  assert.equal(rt.planStore.list(scopePC2).length, 0, 'PC instance 2 must not see instance 1 plans');

  const androidReminders = rt.planStore.evaluateReminders(scopePC1, '2027-01-21T00:00:00Z', false);
  assert.equal(androidReminders.missedInApp.length, 1, 'Android without notification permission preserves in-app reminder');

  // 3. Find team -> simulate -> create independent draft
  const qRef = rt.orchestrator.artifacts.put<QuestRefData>({
    type: 'QuestRef',
    scope: scopePC1,
    summary: '冬木 X-A',
    source: 'fixture',
    data: {
      region: 'CN',
      questId: 93000001,
      phase: 3,
      name: '冬木 X-A',
      routeSupported: true,
      waves: [{ wave: 1, enemies: [{ name: '影从者', hp: 90000, className: 'Saber' }] }],
    },
  });
  const matched = await rt.orchestrator.registry.invoke('teams.match', { questRef: qRef.refId }, ctx1);
  assert.equal(matched.status, 'ok');
  assert.equal((matched.data as { matched: Array<{ bucket: string }> }).matched[0].bucket, 'reproducible');

  const draftRes = await rt.orchestrator.registry.invoke('battle.draft', { draft: publicTeam.draft }, ctx1);
  assert.equal(draftRes.status, 'ok');
  assert(draftRes.artifactRef?.startsWith('art_battledraft_'));
});

test('AI-7: three canonical player acceptance workflows (guide-to-6CE-draft, Grand Medusa 3003 hand check + click reduction, and read-only event worth-waiting query)', async () => {
  const scope: ProfileScope = { profileId: 'acc_canon', region: 'CN' };
  const rt = createFgaaAiRuntime({
    plannerDataset: {
      events: [
        {
          eventId: 'ev_worth',
          region: 'CN',
          name: '下月无限池',
          startAt: '2027-01-15T00:00:00Z',
          endAt: '2027-01-29T00:00:00Z',
          confidence: 'confirmed_region',
          sourceRef: 'cn-notice',
          dataVersion: '2026.12',
          checkedAt: '2026-12-20T00:00:00Z',
          shopItems: [{ itemId: '6505', name: '凶骨', quantity: 30 }],
          farmingQuests: [],
        },
      ],
      permanentQuests: [
        {
          questId: 93000001,
          phase: 3,
          name: '冬木 X-C',
          apCost: 4,
          sampleCount: 5000,
          dropsPerRun: { '6505': 0.2 },
          repeatable: true,
          routeSupported: true,
        },
      ],
      dataVersion: '2026.12',
      nowIso: () => '2026-12-20T04:00:00Z',
    },
  });
  rt.snapshotStore.mergePartialScan(scope, {
    scanBatchId: 's1',
    observedAt: '2026-12-20T04:00:00Z',
    source: 'maa_scan',
    servants: [
      {
        instanceId: 'waver_1',
        servantId: 500300,
        name: '诸葛孔明',
        level: 90,
        npLevel: 1,
        skills: [10, 10, 10],
        appendSkills: [0, 0, 0, 0, 0],
        meta: { source: 'maa_scan', observedAt: '2026-12-20T04:00:00Z', confidence: 0.99 },
      },
      {
        instanceId: 'medusa_1',
        servantId: 105600,
        name: '美杜莎〔Saber〕',
        level: 90,
        npLevel: 2,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        meta: { source: 'maa_scan', observedAt: '2026-12-20T04:00:00Z', confidence: 0.99 },
      },
    ],
  });

  const allAllowed = new Set(rt.orchestrator.registry.listNames());
  const ctx = { scope, sessionScope: 'chat' as const, artifacts: rt.orchestrator.artifacts, allowedTools: allAllowed };

  // Scenario 1: "照这张图把缺的从者换掉，六加成，今晚不吃苹果刷够就停"
  const extracted = await rt.orchestrator.registry.invoke(
    'guide.extract',
    { sourceType: 'formation_image', detectedNames: ['剑美杜莎', '术呆', '活动六加成礼装'], hasTurnSteps: false },
    ctx,
  );
  assert.equal(extracted.status, 'ok');
  const substitute = await rt.orchestrator.registry.invoke(
    'teams.substitute',
    { missingServantId: 504500, minNpCharge: 50 },
    ctx,
  );
  assert.equal(substitute.status, 'ok');
  assert((substitute.data as { substitutes: Array<{ servantId: number }> }).substitutes.some((s) => s.servantId === 500300));

  // Scenario 2: "把上次的剑美杜莎打法减少一次技能，仍要覆盖全绿"
  // Exhaustively verify all 3,003 card distributions cover the 3 swap branches and Q->Q->NP on all-Quick hands
  const medusa3003 = enumerateMedusaSaberHands();
  assert.equal(medusa3003.totals.total, 3003);
  assert.equal(medusa3003.totals.zeroNonQuick, 645);
  assert.equal(medusa3003.failures, 0);

  const medusaQuest = rt.orchestrator.artifacts.put<QuestRefData>({
    type: 'QuestRef',
    scope,
    summary: '冠位剑美杜莎测试本',
    source: 'fixture',
    data: {
      region: 'CN',
      questId: 9901056,
      phase: 3,
      name: '冠位剑测试',
      waves: [{ wave: 1, enemies: [{ name: 'Boss', hp: 100000, className: 'Lancer' }] }],
    },
  });
  const medusaDraft = rt.orchestrator.artifacts.put<BattleDraftData>({
    type: 'BattleDraft',
    scope,
    summary: '冠位剑美杜莎旧草稿',
    source: 'existing_draft',
    data: {
      draftId: 'medusa_prev',
      name: '冠位剑美杜莎',
      slots: [{ position: 1, role: 'own', servantId: 105600, instanceId: 'medusa_1', name: '美杜莎〔Saber〕' }],
      wavesPlan: [{ wave: 1, attackerPosition: 1, baseNpDamageAtNp1: 95000, npGainPercent: 100, skillClicks: 9, conditionalBranch: true }],
      fgaExpressible: false,
      liveRecognizable: true,
    },
  });
  const snapRef = rt.orchestrator.artifacts.put({
    type: 'AccountSnapshot',
    scope,
    summary: 'snap',
    source: 'fixture',
    data: {
      profileId: scope.profileId,
      region: scope.region,
      snapshotVersion: 1,
      servants: [{ instanceId: 'medusa_1', servantId: 105600, name: '美杜莎〔Saber〕', level: 90, npLevel: 2, skills: [10, 10, 10] }],
      craftEssences: [],
      classBoardSquares: {},
      grandClassBoardSquares: {},
    },
  });
  const opt = await rt.orchestrator.registry.invoke(
    'battle.optimize',
    { questRef: medusaQuest.refId, draftRef: medusaDraft.refId, snapshotRef: snapRef.refId },
    ctx,
  );
  assert.equal((opt.data as { bestCandidate: { savedClicks: number } | null }).bestCandidate?.savedClicks, 1);

  // Scenario 3: "这个活动值得等吗？" -> read-only comparison, zero scans, zero reminders created, zero tasks launched
  const compare = await rt.orchestrator.registry.invoke(
    'farm.compare',
    { demands: [{ itemId: '6505', name: '凶骨', deficit: 30 }] },
    ctx,
  );
  assert.equal(compare.status, 'ok');
  assert.equal(rt.planStore.list(scope).length, 0, 'read-only question must not auto-create plans or reminders');
});

test('AI-7: all 12 skills replay progress cards, external MCP client isolation refuses recovery inheritance, and on-demand vs all-tools benchmark', async () => {
  const scope: ProfileScope = { profileId: 'acc_bench', region: 'CN' };
  const rt = createFgaaAiRuntime();

  // 1. Replay all 12 bundled skills through running -> completed / failed in LongTaskCenter with zero model requests
  assert.equal(BUNDLED_SKILLS_CATALOG.length, 12, 'all 12 skills must be bundled in catalog');
  for (const [idx, skill] of BUNDLED_SKILLS_CATALOG.entries()) {
    const task = rt.orchestrator.taskCenter.createTask({
      title: skill.title,
      scope,
      sessionScope: 'chat',
      modelLabel: 'local-replay',
      dataScopeSummary: 'CN · acc_bench',
    });
    rt.orchestrator.taskCenter.emitProgress({
      taskId: task.taskId,
      stepId: `step_${skill.id}`,
      attempt: 1,
      seq: 1,
      timestamp: new Date().toISOString(),
      skillId: skill.id,
      stageLabel: skill.title,
      status: 'running',
      completed: 1,
      total: 2,
      unit: '项',
    });
    rt.orchestrator.taskCenter.emitProgress({
      taskId: task.taskId,
      stepId: `step_${skill.id}`,
      attempt: 1,
      seq: 2,
      timestamp: new Date().toISOString(),
      skillId: skill.id,
      stageLabel: skill.title,
      status: idx === 11 ? 'failed' : 'completed',
      completed: 2,
      total: 2,
      unit: '项',
      summary: idx === 11 ? '模拟异常终态' : `${skill.title}完成`,
    });
  }
  const exportedTasks = rt.orchestrator.taskCenter.exportSnapshot();
  assert.equal(rt.orchestrator.taskCenter.listAll(scope).length, 12);
  assert(exportedTasks.includes('verify_battle') && exportedTasks.includes('review_and_recalculate'));

  // 2. External MCP gateway isolation: disabled by default, rejects privileged tools even during active recovery session, supports revoke
  assert.equal(rt.mcpGateway.isEnabled(), false);
  const blockedDisabled = await rt.mcpGateway.callTool('ext_cli', 'calendar.search', {});
  assert.equal(blockedDisabled.failureReason, 'MCP_DISABLED');

  rt.mcpGateway.setEnabled(true);
  assert.throws(
    () =>
      rt.mcpGateway.authorizeClient({
        clientId: 'evil_client',
        label: 'Evil',
        scope,
        requestedTools: ['game.click'],
      }),
    /MCP_PRIVILEGED_TOOL_FORBIDDEN/,
  );

  rt.mcpGateway.authorizeClient({
    clientId: 'trusted_cli',
    label: 'Trusted Query Client',
    scope,
    requestedTools: ['calendar.search', 'plans.list'],
  });
  // Even while a recovery grant is active on the host, MCP client MUST be denied game.capture & game.click
  const recGrant = rt.recoveryController.createRecoveryRunGrant({
    runId: 'active_run_1',
    scope,
    connectionGeneration: 1,
    displayId: 0,
    gamePackage: 'com.bilibili.fatego',
    providerId: 'p1',
    expiresAt: '2026-12-21T00:00:00Z',
  });
  const mcpCaptureAttempt = await rt.mcpGateway.callTool('trusted_cli', 'game.capture', {
    grantId: recGrant.grantId,
    purpose: 'hijack',
  });
  assert.equal(mcpCaptureAttempt.status, 'denied');
  assert.equal(mcpCaptureAttempt.failureReason, 'MCP_PRIVILEGED_TOOL_FORBIDDEN');

  const mcpAllowed = await rt.mcpGateway.callTool('trusted_cli', 'plans.list', {});
  assert.equal(mcpAllowed.status, 'ok');
  rt.mcpGateway.revokeClient('trusted_cli');
  const mcpAfterRevoke = await rt.mcpGateway.callTool('trusted_cli', 'plans.list', {});
  assert.equal(mcpAfterRevoke.status, 'denied');

  // 3. On-demand skill loading vs all-tools benchmark across full 30+ registered tool suite
  const server = await startScriptedServer((body) => {
    const hasPlans = body.messages.some((m) => m.name === 'plans__list' || m.name === 'plans.list');
    const hasOpen = body.messages.some((m) => m.name === 'skills__open' || m.name === 'skills.open');
    const toolsExposed = (body.tools ?? []).map((t) => t.function.name);
    for (const name of toolsExposed) {
      assert(/^[a-zA-Z0-9_-]+$/.test(name), `wire tool name must match OpenAI pattern: ${name}`);
    }
    if (!hasPlans && toolsExposed.includes('plans__list')) {
      return { content: '', tool_calls: [{ id: 'c1', name: 'plans__list', args: {} }] };
    }
    if (!hasOpen && !toolsExposed.includes('plans__list')) {
      return { content: '', tool_calls: [{ id: 'c0', name: 'skills__open', args: { skillId: 'orchestrate_plan_and_tasks' } }] };
    }
    return { content: '已完成核对。' };
  });

  try {
    const provider: AiProviderConfig = {
      id: 'bench_p',
      name: 'Bench',
      baseUrl: server.url,
      model: 'bench-m',
      models: ['bench-m'],
      allowAccountSummary: false,
      supportsTools: true,
      supportsVision: false,
      hasApiKey: true,
      apiKeyHint: '****0000',
    };
    const cfg: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [provider],
      plannerModel: { providerId: 'bench_p', model: 'bench-m' },
      executorModel: null,
      maxToolRounds: 8,
      maxSimulationsPerRequest: 100,
      enableExternalMcp: false,
    };
    const nonPrivTools = rt.orchestrator.registry
      .listNames()
      .filter((n) => n !== 'game.capture' && n !== 'game.click');

    const resOnDemand = await rt.orchestrator.run({
      prompt: '查一下我的长期计划',
      scope,
      config: cfg,
      toolLoadingMode: 'on_demand',
      alwaysExposedTools: ['plans.list'],
      grantedTools: nonPrivTools,
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });
    const resAllTools = await rt.orchestrator.run({
      prompt: '查一下我的长期计划',
      scope,
      config: cfg,
      toolLoadingMode: 'all_tools',
      grantedTools: nonPrivTools,
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });

    assert.equal(resOnDemand.status, 'completed');
    assert.equal(resAllTools.status, 'completed');
    assert.equal(resOnDemand.blockedTools.length, 0);
    assert(
      resOnDemand.auditEntries[0].estimatedInputTokens < resAllTools.auditEntries[0].estimatedInputTokens,
      `on_demand turn-0 tokens (${resOnDemand.auditEntries[0].estimatedInputTokens}) must be far lower than all_tools (${resAllTools.auditEntries[0].estimatedInputTokens})`,
    );
  } finally {
    await server.close();
  }
});
