import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { FgaaAiOrchestrator } from '../../src/fgaa/ai/agentOrchestrator';
import {
  ContextCompactor,
  ContextOverflowPausedError,
  resolveEffectiveContextWindow,
} from '../../src/fgaa/ai/contextCompactor';
import { createOpenAiHttpTransport } from '../../src/fgaa/ai/hostProxyStream';
import { registerVerifyBattleTools } from '../../src/fgaa/ai/verifyBattleTools';
import type { AiHostConfig, AiProviderConfig, ProfileScope } from '../../src/fgaa/ai/types';

interface CapturedCall {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string; tool_calls?: unknown[]; name?: string }>;
  tools?: Array<{ function: { name: string } }>;
}

async function startMockServer(
  handler: (call: CapturedCall, index: number) => { status: number; json: unknown },
) {
  const calls: CapturedCall[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += String(c)));
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}') as CapturedCall;
      calls.push(parsed);
      const out = handler(parsed, calls.length - 1);
      res.statusCode = out.status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeProvider(id: string, url: string, model: string, contextWindowTokens: number, supportsVision = false): AiProviderConfig {
  return {
    id,
    name: id,
    baseUrl: url,
    model,
    models: [model],
    allowAccountSummary: false,
    supportsTools: true,
    supportsVision,
    contextWindowTokens,
    hasApiKey: true,
    apiKeyHint: '****1234',
  };
}

test('AI-1 compaction: 1,200 simulation results + spent skill instructions reduced locally with ZERO summary calls and full local history preserved', async () => {
  const scope: ProfileScope = { profileId: 'acc_compact_1', region: 'CN' };
  const orchestrator = new FgaaAiOrchestrator();
  registerVerifyBattleTools(orchestrator.registry);

  const server = await startMockServer((call) => {
    // Ensure massive 1,200-row payload was compacted into an ArtifactRef before hitting the model
    const joined = JSON.stringify(call.messages);
    assert(!joined.includes('"simIndex":1199'), '1,200 raw simulation rows must be compacted locally');
    assert(joined.includes('art_runevidence_'), 'compacted toolResult must carry versioned ArtifactRef');
    return {
      status: 200,
      json: {
        model: call.model,
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '已依据缩减摘要完成对比。' } }],
        usage: { prompt_tokens: 400, completion_tokens: 30, total_tokens: 430 },
      },
    };
  });

  try {
    const provider = makeProvider('p_small', server.url, 'small-4k', 4096);
    const config: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [provider],
      plannerModel: { providerId: 'p_small', model: 'small-4k' },
      executorModel: null,
      maxToolRounds: 6,
      maxSimulationsPerRequest: 1200,
      autoCompactionEnabled: true,
      defaultContextWindowTokens: 4096,
      enableExternalMcp: false,
    };

    // Build prior conversation containing a 1,200-row simulation result and two skills.open results
    const thousandSimRows = Array.from({ length: 1200 }, (_, i) => ({
      simIndex: i,
      wave: 3,
      minDamage: 180000 + i * 15,
      npAfter: 100,
    }));
    const bigToolPayload = JSON.stringify({
      status: 'ok',
      summary: '已完成 1200 组批量模拟，最高最低伤 197,985',
      data: { rows: thousandSimRows },
    });
    const priorMessages: AgentMessage[] = [
      { role: 'user', content: '帮我跑 1200 组方案对比', timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc_open_old', name: 'skills.open', arguments: { skillId: 'verify_battle' } }],
        api: 'openai-completions',
        provider: 'p_small',
        model: 'small-4k',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: 2,
      },
      {
        role: 'toolResult',
        toolCallId: 'tc_open_old',
        toolName: 'skills.open',
        content: [{ type: 'text', text: JSON.stringify({ summary: { id: 'verify_battle', title: '验证打法' }, instructions: '长技能说明'.repeat(200), grantedTools: ['battle.simulate'] }) }],
        isError: false,
        timestamp: 3,
      },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc_open_new', name: 'skills.open', arguments: { skillId: 'optimize_battle' } }],
        api: 'openai-completions',
        provider: 'p_small',
        model: 'small-4k',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: 4,
      },
      {
        role: 'toolResult',
        toolCallId: 'tc_open_new',
        toolName: 'skills.open',
        content: [{ type: 'text', text: JSON.stringify({ summary: { id: 'optimize_battle', title: '搜索改进方案' }, instructions: '短说明', grantedTools: ['battle.optimize'] }) }],
        isError: false,
        timestamp: 5,
      },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc_sim_1200', name: 'battle.simulate', arguments: { count: 1200 } }],
        api: 'openai-completions',
        provider: 'p_small',
        model: 'small-4k',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: 6,
      },
      {
        role: 'toolResult',
        toolCallId: 'tc_sim_1200',
        toolName: 'battle.simulate',
        content: [{ type: 'text', text: bigToolPayload }],
        isError: false,
        timestamp: 7,
      },
    ];

    const res = await orchestrator.run({
      prompt: '总结一下领先方案',
      scope,
      config,
      initialMessages: priorMessages,
      grantedTools: ['battle.simulate'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.compactionStats?.summaryCalls, 0, 'local reduction alone was sufficient; summaryCalls must be 0');
    assert((res.compactionStats?.localReductionsApplied ?? 0) >= 2, 'must compact 1200-row toolResult and old skills.open');
    assert((res.rawHistoryCount ?? 0) >= priorMessages.length + 2, 'raw local chat history must remain intact for user review');
  } finally {
    await server.close();
  }
});

test('AI-1 compaction: long dialogue incremental segmented summary preserves latest "不吃苹果" constraint, completed orderChange non-replay, atomic toolCall/toolResult boundaries, and checkpoint resume skips covered history', async () => {
  const scope: ProfileScope = { profileId: 'acc_compact_2', region: 'CN' };
  const orchestrator = new FgaaAiOrchestrator();

  let summaryRequests = 0;
  let finalChatPayload: CapturedCall | null = null;
  const server = await startMockServer((call) => {
    const sys = String(call.messages[0]?.content ?? '');
    if (sys.includes('上下文压缩器')) {
      summaryRequests += 1;
      return {
        status: 200,
        json: {
          model: call.model,
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '摘要：玩家最新限制为不吃苹果；第 1 波已完成换人（禁止重放）；待继续规划第 2 波。',
              },
            },
          ],
          usage: { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 },
        },
      };
    }
    finalChatPayload = call;
    return {
      status: 200,
      json: {
        model: call.model,
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: '明白：遵守不吃苹果限制，且不重放已完成的换人。' },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 30, total_tokens: 330 },
      },
    };
  });

  try {
    const provider = makeProvider('p_tiny', server.url, 'tiny-1200', 1200);
    const config: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [provider],
      plannerModel: { providerId: 'p_tiny', model: 'tiny-1200' },
      executorModel: null,
      maxToolRounds: 6,
      maxSimulationsPerRequest: 100,
      autoCompactionEnabled: true,
      defaultContextWindowTokens: 1200,
      enableExternalMcp: false,
    };

    const longHistory: AgentMessage[] = [];
    for (let i = 0; i < 6; i += 1) {
      longHistory.push({
        role: 'user',
        content:
          i === 1
            ? '重要修正：今晚绝对不吃苹果，而且不要消耗圣晶石。' + '说明背景文字'.repeat(25)
            : `第 ${i + 1} 轮讨论：详细分析阵容与副本收益。` + '背景记录内容'.repeat(25),
        timestamp: i * 10 + 1,
      });
      longHistory.push({
        role: 'assistant',
        content: [
          {
            type: 'text',
            text:
              i === 2
                ? '已确认：第 1 波已完成换人（orderChange confirmed），后续绝不重放换人。' + '记录'.repeat(20)
                : `第 ${i + 1} 轮分析回复。` + '详细推演'.repeat(20),
          },
        ],
        api: 'openai-completions',
        provider: 'p_tiny',
        model: 'tiny-1200',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: i * 10 + 2,
      });
    }
    // Tool call + tool result sitting right across the compaction boundary
    longHistory.push({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc_boundary_1', name: 'battle.validate', arguments: { draftRef: 'd1' } }],
      api: 'openai-completions',
      provider: 'p_tiny',
      model: 'tiny-1200',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 90,
    });
    longHistory.push({
      role: 'toolResult',
      toolCallId: 'tc_boundary_1',
      toolName: 'battle.validate',
      content: [{ type: 'text', text: '{"status":"ok","summary":"结构通过"}' }],
      isError: false,
      timestamp: 91,
    });

    const res = await orchestrator.run({
      prompt: '继续给出第 2 波安排',
      scope,
      config,
      initialMessages: longHistory,
      keepRecentGroups: 2,
      grantedTools: ['battle.validate'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });

    assert.equal(res.status, 'completed');
    assert(summaryRequests >= 1, 'long dialogue exceeding tiny window must trigger incremental summary');
    assert(finalChatPayload !== null);
    const wireMessages = (finalChatPayload as CapturedCall).messages;
    const wireSerialized = JSON.stringify(wireMessages);
    assert(wireSerialized.includes('不吃苹果'), 'latest "不吃苹果" constraint must survive compaction');
    assert(wireSerialized.includes('已完成换人'), 'completed orderChange marker must survive compaction');
    assert(wireSerialized.includes('不能恢复任何已撤销的权限'), 'summary must explicitly state revoked permissions are not restored');

    // Verify atomic toolCall/toolResult pairing: every role=tool must have a matching preceding toolCall
    const seenToolCallIds = new Set<string>();
    for (const m of wireMessages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls as Array<{ id: string }>) seenToolCallIds.add(tc.id);
      }
      if (m.role === 'tool') {
        assert(
          m.tool_call_id && seenToolCallIds.has(m.tool_call_id),
          `orphaned toolResult ${m.tool_call_id} must never be emitted across compaction boundary`,
        );
      }
    }

    // Resume task using the saved CompactionCheckpoint -> must skip already-covered history with ZERO new summary calls!
    const savedCheckpoint = res.compactionStats!.checkpoint!;
    assert(savedCheckpoint && savedCheckpoint.coveredMessageCount > 0);
    const summaryBeforeResume = summaryRequests;

    const resumed = await orchestrator.run({
      prompt: '恢复检查：核对第 2 波结论',
      scope,
      config,
      initialMessages: longHistory,
      initialCompactionCheckpoint: savedCheckpoint,
      keepRecentGroups: 2,
      grantedTools: ['battle.validate'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(
      summaryRequests,
      summaryBeforeResume,
      'resuming with valid CompactionCheckpoint must skip covered history without re-summarizing',
    );
  } finally {
    await server.close();
  }
});

test('AI-1 compaction: switching to small-window executor model, image removal/revocation, summary network failure checkpoint preservation, overflow retry, essential-content pause, and zero compaction on UI refresh', async () => {
  const scope: ProfileScope = { profileId: 'acc_compact_3', region: 'CN' };
  const orchestrator = new FgaaAiOrchestrator();

  // 1. Direct unit test: image stripped after use & revoked image never sent + incomplete toolCall never truncated
  const compactor = new ContextCompactor();
  const dummyTransport = {
    chat: async () => {
      throw new Error('SUMMARY_NETWORK_DOWN');
    },
  };
  const providerWithImg = makeProvider('p_img', 'http://127.0.0.1:1/v1', 'm', 8192, true);
  const msgsWithImageAndIncompleteTool: AgentMessage[] = [
    { role: 'system', content: 'sys', timestamp: 0 },
    {
      role: 'user',
      content: [
        { type: 'text', text: '旧截图消息' },
        { type: 'image', data: 'QUJDRA==', mimeType: 'image/png' },
      ],
      timestamp: 1,
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: '新消息带截图' },
        { type: 'image', data: 'REVGRw==', mimeType: 'image/png' },
      ],
      timestamp: 2,
    },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc_inflight', name: 'battle.validate', arguments: {} }],
      api: 'openai-completions',
      provider: 'p_img',
      model: 'm',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 3,
    },
  ];

  // With image grant revoked -> ALL images (old and new) stripped!
  const afterRevoke = await compactor.transform(msgsWithImageAndIncompleteTool, {
    enabled: true,
    scope,
    provider: providerWithImg,
    modelId: 'm',
    defaultContextWindowTokens: 8192,
    allowImages: true,
    imageGrantRevoked: true,
    artifacts: orchestrator.artifacts,
    transport: dummyTransport,
  });
  const afterRevokeStr = JSON.stringify(afterRevoke);
  assert(!afterRevokeStr.includes('QUJDRA==') && !afterRevokeStr.includes('REVGRw=='), 'revoked images must be stripped');
  assert(afterRevokeStr.includes('tc_inflight'), 'incomplete toolCall must never be truncated');
  assert.equal(compactor.stats.imagesStripped, 2);

  // 2. Summary network failure preserves previous valid checkpoint
  const priorCp = {
    version: 1,
    summaryText: '有效旧检查点',
    coveredUntilGroupIndex: 1,
    coveredMessageCount: 1,
    protectedConstraints: ['不吃苹果'],
    completedActions: [],
    keyArtifactRefs: [],
    updatedAt: '2026-12-20T01:00:00Z',
    providerId: 'p_tiny',
    model: 'm',
  };
  const failingCompactor = new ContextCompactor(priorCp);
  const bigMsgs: AgentMessage[] = [
    { role: 'system', content: 'sys', timestamp: 0 },
    { role: 'user', content: '已覆盖消息', timestamp: 1 },
    { role: 'user', content: '大段历史A'.repeat(200), timestamp: 2 },
    { role: 'user', content: '大段历史B'.repeat(200), timestamp: 3 },
    { role: 'user', content: '最新提问', timestamp: 4 },
  ];
  await assert.rejects(
    () =>
      failingCompactor.transform(bigMsgs, {
        enabled: true,
        scope,
        provider: makeProvider('p_tiny', 'http://127.0.0.1:1/v1', 'm', 600),
        modelId: 'm',
        defaultContextWindowTokens: 600,
        keepRecentGroups: 1,
        allowImages: false,
        artifacts: orchestrator.artifacts,
        transport: dummyTransport,
      }),
    /SUMMARY_NETWORK_DOWN/,
  );
  assert.deepEqual(
    failingCompactor.getCheckpoint(),
    priorCp,
    'failed summary must preserve previous valid checkpoint unchanged',
  );

  // 3. Required protected content alone exceeding tiny window -> pauses cleanly with ContextOverflowPausedError
  const tinyCompactor = new ContextCompactor();
  await assert.rejects(
    () =>
      tinyCompactor.transform(
        [
          { role: 'system', content: '核心系统指令'.repeat(180), timestamp: 0 },
          { role: 'user', content: '必须保留的硬限制：不吃苹果。' + '必需上下文'.repeat(180), timestamp: 1 },
        ],
        {
          enabled: true,
          scope,
          provider: makeProvider('p_micro', 'http://127.0.0.1:1/v1', 'm', 512),
          modelId: 'm',
          defaultContextWindowTokens: 512,
          allowImages: false,
          artifacts: orchestrator.artifacts,
          transport: dummyTransport,
        },
      ),
    (err: unknown) => err instanceof ContextOverflowPausedError && err.code === 'CONTEXT_OVERFLOW_PAUSED',
  );

  // 4. Dual-model handoff (Large Planner 32k -> Small Executor 1.2k) + server context-overflow bounded retry (1 retry)
  let mainAttempts = 0;
  let serverCallsForSmallExec = 0;
  const server = await startMockServer((call) => {
    const sys = String(call.messages[0]?.content ?? '');
    if (sys.includes('上下文压缩器')) {
      return {
        status: 200,
        json: {
          model: call.model,
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '压缩摘要：保留硬限制。' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        },
      };
    }
    if (call.model === 'big-planner') {
      return {
        status: 200,
        json: {
          model: 'big-planner',
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'open_v', type: 'function', function: { name: 'skills.open', arguments: JSON.stringify({ skillId: 'verify_battle' }) } }],
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 25, total_tokens: 225 },
        },
      };
    }
    // Small executor model
    serverCallsForSmallExec += 1;
    mainAttempts += 1;
    if (mainAttempts === 1) {
      // Simulate upstream provider returning context overflow error -> triggers pi-ai isContextOverflow bounded retry
      return {
        status: 400,
        json: { error: { message: 'Your input exceeds the context window of this model' } },
      };
    }
    return {
      status: 200,
      json: {
        model: 'small-executor',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '小窗口执行模型压缩重试后成功完成。' } }],
        usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 },
      },
    };
  });

  try {
    const planner = makeProvider('p_big', server.url, 'big-planner', 32768);
    const executor = makeProvider('p_small_exec', server.url, 'small-executor', 1200);
    const dualCfg: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [planner, executor],
      plannerModel: { providerId: 'p_big', model: 'big-planner' },
      executorModel: { providerId: 'p_small_exec', model: 'small-executor' },
      maxToolRounds: 6,
      maxSimulationsPerRequest: 100,
      autoCompactionEnabled: true,
      defaultContextWindowTokens: 1200,
      enableExternalMcp: false,
    };

    const seedHistory: AgentMessage[] = [
      { role: 'user', content: '历史对话1：不吃苹果' + '细节'.repeat(40), timestamp: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '历史回复1' + '细节'.repeat(40) }],
        api: 'openai-completions',
        provider: 'p_big',
        model: 'big-planner',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: 2,
      },
      { role: 'user', content: '历史对话2' + '细节'.repeat(40), timestamp: 3 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '历史回复2' + '细节'.repeat(40) }],
        api: 'openai-completions',
        provider: 'p_big',
        model: 'big-planner',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: 4,
      },
    ];

    const res = await orchestrator.run({
      prompt: '请验证打法',
      scope,
      config: dualCfg,
      initialMessages: seedHistory,
      keepRecentGroups: 2,
      grantedTools: ['battle.validate', 'battle.simulate'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });

    assert.equal(res.status, 'completed');
    assert.equal(serverCallsForSmallExec, 2, 'executor should retry once after overflow compaction reduces input');
    assert.equal(res.compactionStats?.overflowRetries, 1);

    // 5. Re-entering chat & refreshing progress card emit ZERO summary calls
    const summaryBeforeUiRefresh = res.compactionStats?.summaryCalls ?? 0;
    const task = orchestrator.taskCenter.createTask({
      title: 'UI 刷新测试',
      scope,
      sessionScope: 'chat',
      modelLabel: 'small-executor',
      dataScopeSummary: 'CN · acc_compact_3',
    });
    orchestrator.taskCenter.emitProgress({
      taskId: task.taskId,
      stepId: 's1',
      attempt: 1,
      seq: 1,
      timestamp: new Date().toISOString(),
      stageLabel: '刷新进度',
      status: 'running',
      completed: 5,
      total: 10,
    });
    const snap = orchestrator.taskCenter.exportSnapshot();
    assert(snap.includes('UI 刷新测试'));
    assert.equal(res.compactionStats?.summaryCalls ?? 0, summaryBeforeUiRefresh);
  } finally {
    await server.close();
  }
});

test('AI-1 compaction regression: never strip unread active tool results (catalog.resolve / web.find) before the model reads them, while still compacting historical tool results', async () => {
  const scope: ProfileScope = { profileId: 'acc_compact_active_tool', region: 'CN' };
  const orchestrator = new FgaaAiOrchestrator();
  const compactor = new ContextCompactor();
  const provider = makeProvider('p_mid', 'http://127.0.0.1:1/v1', 'mid-4k', 4096);

  const oldDump = JSON.stringify({
    status: 'ok',
    summary: '旧模拟结果 200 行',
    data: { rows: Array.from({ length: 200 }, (_, i) => ({ idx: i, dmg: 100000 + i })) },
  });
  const activeCatalogPayload = JSON.stringify({
    status: 'incomplete',
    summary: '名称「尼禄」在 Chaldea 中存在 3 个候选',
    data: {
      ambiguous: true,
      candidates: [
        { id: 100500, name: '尼禄·克劳狄乌斯', note: '红尼禄'.repeat(90) },
        { id: 100600, name: '尼禄〔花嫁〕', note: '花嫁尼禄'.repeat(90) },
        { id: 503200, name: '尼禄〔Caster〕', note: '水尼禄'.repeat(90) },
      ],
    },
  });
  const activeWebFindPayload = JSON.stringify({
    status: 'ok',
    summary: '在已读网页中找到 2 处匹配',
    data: {
      paragraphMatches: [
        { locationRef: 'doc1#p12', matchedText: '活动兑换截止：2026年5月17日 13:59 ' + '正文细节'.repeat(120) },
      ],
    },
  });

  const conversation: AgentMessage[] = [
    { role: 'system', content: 'sys', timestamp: 0 },
    { role: 'user', content: '先查一下旧模拟，再帮我消歧义尼禄和查兑换截止日期', timestamp: 1 },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc_old_sim', name: 'battle.simulate', arguments: {} }],
      api: 'openai-completions',
      provider: 'p_mid',
      model: 'mid-4k',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 2,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc_old_sim',
      toolName: 'battle.simulate',
      content: [{ type: 'text', text: oldDump }],
      isError: false,
      timestamp: 3,
    },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc_cat', name: 'catalog.resolve', arguments: { query: '尼禄' } },
        { type: 'toolCall', id: 'tc_find', name: 'web.find', arguments: { docId: 'doc1', keyword: '兑换截止' } },
      ],
      api: 'openai-completions',
      provider: 'p_mid',
      model: 'mid-4k',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 4,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc_cat',
      toolName: 'catalog.resolve',
      content: [{ type: 'text', text: activeCatalogPayload }],
      isError: false,
      timestamp: 5,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc_find',
      toolName: 'web.find',
      content: [{ type: 'text', text: activeWebFindPayload }],
      isError: false,
      timestamp: 6,
    },
  ];

  const transformed = await compactor.transform(conversation, {
    enabled: true,
    scope,
    provider,
    modelId: 'mid-4k',
    defaultContextWindowTokens: 4096,
    allowImages: false,
    artifacts: orchestrator.artifacts,
    transport: {
      chat: async () => {
        throw new Error('should not need summary call when historical dump reduction suffices');
      },
    },
  });

  const serialized = JSON.stringify(transformed);
  assert(!serialized.includes('"idx":199'), 'historical already-read oversized toolResult must still be compacted');
  assert(serialized.includes('尼禄〔花嫁〕'), 'unread active catalog.resolve candidate list must remain intact for the model');
  assert(serialized.includes('2026年5月17日 13:59'), 'unread active web.find matched snippet must remain intact for the model');
});

test('AI-1 compaction regression: empty summarizer response never commits empty summaryText checkpoint, and corrupted empty initial checkpoint is ignored', async () => {
  const scope: ProfileScope = { profileId: 'acc_compact_empty_sum', region: 'CN' };
  const orchestrator = new FgaaAiOrchestrator();
  const provider = makeProvider('p_tiny', 'http://127.0.0.1:1/v1', 'tiny-1200', 1200);

  const longMsgs: AgentMessage[] = [{ role: 'system', content: 'sys', timestamp: 0 }];
  for (let i = 0; i < 6; i += 1) {
    longMsgs.push({
      role: 'user',
      content: `第 ${i + 1} 轮目标：规划凶骨刷取与日程，绝不吃苹果。` + '详细要求'.repeat(30),
      timestamp: i * 10 + 1,
    });
    longMsgs.push({
      role: 'assistant',
      content: [{ type: 'text', text: `第 ${i + 1} 轮已完成 plans.draft 和 schedule.upsert。` + '记录'.repeat(25) }],
      api: 'openai-completions',
      provider: 'p_tiny',
      model: 'tiny-1200',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: i * 10 + 2,
    });
  }

  // Case 1: Summarizer returns empty/whitespace content -> deterministic fallback keeps summaryText non-empty
  const compactor = new ContextCompactor();
  const out = await compactor.transform(longMsgs, {
    enabled: true,
    scope,
    provider,
    modelId: 'tiny-1200',
    defaultContextWindowTokens: 1200,
    keepRecentGroups: 2,
    allowImages: false,
    artifacts: orchestrator.artifacts,
    transport: {
      chat: async (payload) => ({
        requestId: payload.requestId,
        providerId: payload.providerId,
        model: payload.model,
        content: '   \n  ',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 100, completionTokens: 0, totalTokens: 100, known: true },
        durationMs: 10,
        statusCode: 200,
      }),
    },
  });

  const cp = compactor.getCheckpoint();
  assert(cp !== null, 'checkpoint should be created with deterministic fallback summary');
  assert(cp.summaryText.trim().length > 0, 'checkpoint summaryText must NEVER be empty string');
  assert(
    cp.summaryText.includes('plans.draft') || cp.summaryText.includes('凶骨'),
    'deterministic fallback summary must preserve concrete prior steps',
  );
  assert(JSON.stringify(out).includes('不吃苹果'), 'protected constraint must survive fallback compaction');

  // Case 2: Corrupted persisted checkpoint with summaryText="" must NOT slice away raw messages!
  const corruptedCompactor = new ContextCompactor({
    version: 1,
    summaryText: '',
    coveredUntilGroupIndex: 4,
    coveredMessageCount: 8,
    protectedConstraints: [],
    completedActions: [],
    keyArtifactRefs: [],
    updatedAt: '2026-12-22T00:00:00Z',
    providerId: 'p_tiny',
    model: 'tiny-1200',
  });
  const shortMsgs: AgentMessage[] = [
    { role: 'system', content: 'sys', timestamp: 0 },
    ...Array.from({ length: 10 }, (_, idx) => ({
      role: 'user' as const,
      content: `重要历史消息_${idx}`,
      timestamp: idx + 1,
    })),
  ];
  const recoveredOut = await corruptedCompactor.transform(shortMsgs, {
    enabled: true,
    scope,
    provider: makeProvider('p_big', 'http://127.0.0.1:1/v1', 'big-16k', 16384),
    modelId: 'big-16k',
    defaultContextWindowTokens: 16384,
    allowImages: false,
    artifacts: orchestrator.artifacts,
    transport: {
      chat: async () => {
        throw new Error('should not call summarizer');
      },
    },
  });
  assert(
    JSON.stringify(recoveredOut).includes('重要历史消息_0'),
    'corrupted empty-summary checkpoint must be ignored so earlier raw messages are preserved',
  );
});

test('AI-1 compaction: resolves real modelCatalog context window when provider.contextWindowTokens is null and preserves large tool results without artificial 16K truncation', async () => {
  const deepseekProvider: AiProviderConfig = {
    id: 'p_ds',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    models: ['deepseek-flash'],
    allowAccountSummary: false,
    supportsTools: true,
    supportsVision: null,
    contextWindowTokens: null,
    hasApiKey: true,
    apiKeyHint: '****1234',
  };

  // Must automatically resolve real catalog window (1,048,576) instead of throttling to legacy 16,384
  const resolved = resolveEffectiveContextWindow(deepseekProvider, 'deepseek-flash', 16384);
  assert(resolved >= 128_000, `expected real catalog window >= 128k, got ${resolved}`);

  // Explicit user override must still win
  assert.equal(
    resolveEffectiveContextWindow({ ...deepseekProvider, contextWindowTokens: 32768 }, 'deepseek-flash', 65536),
    32768,
  );

  // Unknown custom model falls back to configured defaultWindow (65536)
  assert.equal(
    resolveEffectiveContextWindow(
      { ...deepseekProvider, name: 'CustomLocal', baseUrl: 'http://127.0.0.1:11434/v1', model: 'my-unknown-model' },
      'my-unknown-model',
      65536,
    ),
    65536,
  );

  // A 22 KB active tool result + prior 6 KB tool result must pass completely untouched under 1M window
  const scope: ProfileScope = { profileId: 'acc_real_win', region: 'CN' };
  const orchestrator = new FgaaAiOrchestrator();
  const compactor = new ContextCompactor();
  const payload22k = JSON.stringify({ status: 'ok', data: { events: Array.from({ length: 80 }, (_, i) => ({ id: i, name: `活动_${i}_${'x'.repeat(220)}` })) } });
  const msgs: AgentMessage[] = [
    { role: 'system', content: 'sys', timestamp: 0 },
    { role: 'user', content: '未来最值得刷的活动是什么？', timestamp: 1 },
    {
      role: 'toolResult',
      toolCallId: 'tc_cal_1',
      toolName: 'calendar.search',
      content: [{ type: 'text', text: payload22k }],
      isError: false,
      timestamp: 2,
    } as AgentMessage,
  ];
  const out = await compactor.transform(msgs, {
    enabled: true,
    scope,
    provider: deepseekProvider,
    modelId: 'deepseek-flash',
    defaultContextWindowTokens: 16384,
    allowImages: false,
    artifacts: orchestrator.artifacts,
    transport: {
      chat: async () => {
        throw new Error('must not summarize under 1M window');
      },
    },
  });
  assert.equal(compactor.stats.localReductionsApplied, 0);
  assert.equal(compactor.stats.summaryCalls, 0);
  assert(compactor.stats.lastBudgetTokens > 100_000);
  assert(JSON.stringify(out).includes('活动_79_'), 'full 22KB tool result must remain intact');
});
