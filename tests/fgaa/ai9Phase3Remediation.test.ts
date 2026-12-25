import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
  AccountScanReviewStore,
  applyAccountScanWriteback,
  buildAccountScanTaskParams,
  parseAccountScanRunReport,
} from '../../src/fgaa/ai/accountScanBridge.ts';
import { AccountSnapshotStore } from '../../src/fgaa/ai/accountSnapshot.ts';
import { FgaaAiOrchestrator } from '../../src/fgaa/ai/agentOrchestrator.ts';
import { ArtifactStore } from '../../src/fgaa/ai/artifactStore.ts';
import {
  aiEnUS,
  aiJaJP,
  aiKoKR,
  aiZhCN,
  aiZhTW,
} from '../../src/fgaa/ai/aiI18n.ts';
import {
  queryChaldeaDualRegion,
  type ChaldeaDataProvider,
} from '../../src/fgaa/ai/chaldeaDataAdapter.ts';
import { ChatSessionStore } from '../../src/fgaa/ai/chatSessionStore.ts';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime.ts';
import {
  DailyAutomationManager,
  DEFAULT_MAPPED_NAVIGATION_ROUTES,
} from '../../src/fgaa/ai/dailyAutomationManager.ts';
import {
  buildWireMessages,
  createHostProxyStreamFn,
  type HostProxyChatPayload,
  type HostProxyTransport,
} from '../../src/fgaa/ai/hostProxyStream.ts';
import {
  compareFarmingRoutes,
  type EventScheduleItem,
} from '../../src/fgaa/ai/longTermPlanner.ts';
import { SandboxWorkspaceManager } from '../../src/fgaa/ai/sandboxWorkspace.ts';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiHostConfig,
  type ProfileScope,
} from '../../src/fgaa/ai/types.ts';
import { compactWebFindOutput, type WebFindOutput } from '../../src/fgaa/ai/webTools.ts';
import {
  coreUiEnUS,
  coreUiJaJP,
  coreUiKoKR,
  coreUiZhCN,
  coreUiZhTW,
} from '../../src/fgaa/coreUiI18n.ts';
import type { RuntimeRun } from '../../src/fgaa/runtimeEvents.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const SCOPE_CN: ProfileScope = { profileId: 'prof_phase3', region: 'CN' };

async function withViteSsr<T>(fn: (load: (id: string) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
  const server = await createServer({
    root: mxuRoot,
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  try {
    return await fn((id) => server.ssrLoadModule(id));
  } finally {
    await server.close();
  }
}

// ============================================================================
// A3-1, A3-5 UI helper, A2-d Navigation OTA bridge (aliased modules via Vite SSR)
// ============================================================================

test('A3-1, A3-5 & A2-d: readiness probe fallback, sandbox dep check, and Navigation OTA IPC contracts', async () => {
  await withViteSsr(async (load) => {
    const aiHostBridge = (await load('/src/fgaa/ai/aiHostBridge.ts')) as {
      probeChaldeaLocalReadiness: (deps?: {
        getShellData?: () => { readyOnce: boolean; phase: string };
        isTauriEnv?: () => boolean;
        invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
        bypassCache?: boolean;
      }) => Promise<{ downloaded: boolean; stale: boolean; updatedAt?: string }>;
      applyConnectionTestResultToConfig: (
        config: AiHostConfig,
        providerId: string,
        result: {
          ok: boolean;
          statusCode: number;
          durationMs: number;
          supportsTools: boolean | null;
          supportsVision?: boolean | null;
          modelEcho: string | null;
          errorCode: string | null;
          message: string;
        },
      ) => { nextConfig: AiHostConfig; changed: boolean };
    };
    const sandboxPanel = (await load('/src/fgaa/ai/SandboxWorkspacePanel.tsx')) as {
      findUnmetSandboxDependencies: (
        operations: readonly { opId: string; label: string; dependsOn?: string[] }[],
        selectedOpIds: readonly string[],
      ) => Array<{ opId: string; opLabel: string; missingDepId: string }>;
    };
    const navOta = (await load('/src/fgaa/NavigationOtaSettingsSection.tsx')) as {
      fetchNavigationOtaStatus: (
        invokeFn: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
      ) => Promise<{ activeVersion: string | null; canRollback: boolean }>;
      checkAndInstallNavigationOta: (
        manifestUrl: string,
        invokeFn: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
      ) => Promise<{ status: string }>;
      rollbackNavigationOta: (
        invokeFn: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
      ) => Promise<{ ok: boolean }>;
    };

    // 1. A3-1: chaldea_get_local_readiness primary probe
    const calls: string[] = [];
    const res1 = await aiHostBridge.probeChaldeaLocalReadiness({
      getShellData: () => ({ readyOnce: false, phase: 'idle' }),
      isTauriEnv: () => true,
      bypassCache: true,
      invokeFn: async <T>(cmd: string): Promise<T> => {
        calls.push(cmd);
        return {
          ready: true,
          dataDir: 'C:/fgaa/chaldea',
          servantCount: 420,
          ceCount: 2100,
          itemCount: 300,
          version: '2026.12.22',
        } as T;
      },
    });
    assert.equal(res1.downloaded, true);
    assert.equal(res1.stale, false);
    assert.equal(res1.updatedAt, '2026.12.22');
    assert.deepEqual(calls, ['chaldea_get_local_readiness']);

    // 2. A3-1: fallback to chaldea_query_catalog if readiness command unavailable
    const fallbackCalls: string[] = [];
    const res2 = await aiHostBridge.probeChaldeaLocalReadiness({
      getShellData: () => ({ readyOnce: false, phase: 'skipped' }),
      isTauriEnv: () => true,
      bypassCache: true,
      invokeFn: async <T>(cmd: string): Promise<T> => {
        fallbackCalls.push(cmd);
        if (cmd === 'chaldea_get_local_readiness') {
          throw new Error('command not found');
        }
        return { entries: [{ id: 100100, name: '阿尔托莉雅' }] } as T;
      },
    });
    assert.equal(res2.downloaded, true);
    assert.deepEqual(fallbackCalls, ['chaldea_get_local_readiness', 'chaldea_query_catalog']);

    // 3. A3-5: findUnmetSandboxDependencies detects missing prerequisite
    const unmet = sandboxPanel.findUnmetSandboxDependencies(
      [
        { opId: 'op_mc', label: '换礼装' },
        { opId: 'op_s1', label: '1面技能', dependsOn: ['op_mc'] },
      ],
      ['op_s1'],
    );
    assert.equal(unmet.length, 1);
    assert.equal(unmet[0].missingDepId, 'op_mc');

    // 4. A2-d: Navigation OTA IPC calls match Rust #96 signatures
    const seen: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const mockInvoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      seen.push({ cmd, args });
      if (cmd === 'navigation_ota_status') {
        return {
          activeVersion: '2026.12.22-m5',
          previousVersion: '2026.10.31-m2',
          activeRoot: 'C:/data/navigation-ota/versions/2026.12.22-m5',
          manifestUrl: 'https://example.com/nav/manifest.json',
          pinnedRuns: 0,
          canRollback: true,
          lastError: null,
        } as T;
      }
      if (cmd === 'navigation_ota_check_and_install') {
        return {
          status: 'installed',
          activeVersion: '2026.12.23-m5',
          previousVersion: '2026.12.22-m5',
          reason: null,
          message: 'installed ok',
        } as T;
      }
      if (cmd === 'navigation_ota_rollback') {
        return {
          ok: true,
          activeVersion: '2026.12.22-m5',
          previousVersion: null,
          reason: null,
          message: 'rolled back',
        } as T;
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    };

    const st = await navOta.fetchNavigationOtaStatus(mockInvoke);
    assert.equal(st.activeVersion, '2026.12.22-m5');
    assert.equal(st.canRollback, true);

    const emptyRejected = await navOta.checkAndInstallNavigationOta('   ', mockInvoke);
    assert.equal(emptyRejected.status, 'rejected');

    const installed = await navOta.checkAndInstallNavigationOta(
      'https://example.com/nav/manifest.json',
      mockInvoke,
    );
    assert.equal(installed.status, 'installed');

    const rb = await navOta.rollbackNavigationOta(mockInvoke);
    assert.equal(rb.ok, true);

    assert.deepEqual(
      seen.map((s) => s.cmd),
      ['navigation_ota_status', 'navigation_ota_check_and_install', 'navigation_ota_rollback'],
    );
    assert.equal(seen[1].args?.manifestUrl, 'https://example.com/nav/manifest.json');

    // 5. Multimodal supportsVision persistence from fgaa_ai_test_connection
    const baseCfg: AiHostConfig = {
      ...DEFAULT_AI_HOST_CONFIG,
      enabled: true,
      providers: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-flash',
          models: ['deepseek-flash'],
          allowAccountSummary: false,
          supportsTools: null,
          supportsVision: null,
          hasApiKey: true,
          apiKeyHint: '****1234',
        },
      ],
    };
    const updatedVision = aiHostBridge.applyConnectionTestResultToConfig(baseCfg, 'deepseek', {
      ok: true,
      statusCode: 200,
      durationMs: 120,
      supportsTools: true,
      supportsVision: true,
      modelEcho: 'deepseek-flash',
      errorCode: null,
      message: 'ok',
    });
    assert.equal(updatedVision.changed, true);
    assert.equal(updatedVision.nextConfig.providers[0].supportsTools, true);
    assert.equal(updatedVision.nextConfig.providers[0].supportsVision, true);

    const textOnlyVision = aiHostBridge.applyConnectionTestResultToConfig(
      updatedVision.nextConfig,
      'deepseek',
      {
        ok: true,
        statusCode: 200,
        durationMs: 95,
        supportsTools: true,
        supportsVision: false,
        modelEcho: 'deepseek-chat',
        errorCode: null,
        message: 'ok',
      },
    );
    assert.equal(textOnlyVision.changed, true);
    assert.equal(textOnlyVision.nextConfig.providers[0].supportsVision, false);

    // Null supportsVision preserves existing value without clobbering
    const preserved = aiHostBridge.applyConnectionTestResultToConfig(
      updatedVision.nextConfig,
      'deepseek',
      {
        ok: true,
        statusCode: 200,
        durationMs: 80,
        supportsTools: true,
        supportsVision: null,
        modelEcho: 'deepseek-flash',
        errorCode: null,
        message: 'ok',
      },
    );
    assert.equal(preserved.changed, false);
    assert.equal(preserved.nextConfig.providers[0].supportsVision, true);
  });
});

test('Multimodal toolResult image forwarding emits follow-up user image_url after contiguous tool messages and enforces PRIVACY_BLOCKED when allowImages=false', () => {
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const conversation = [
    { role: 'user' as const, content: '请检查当前游戏截图', timestamp: 1 },
    {
      role: 'assistant' as const,
      content: [
        { type: 'toolCall' as const, id: 'tc_cap', name: 'game.capture', arguments: {} },
        { type: 'toolCall' as const, id: 'tc_info', name: 'account.coverage', arguments: {} },
      ],
      api: 'openai-completions' as const,
      provider: 'deepseek',
      model: 'deepseek-flash',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse' as const,
      timestamp: 2,
    },
    {
      role: 'toolResult' as const,
      toolCallId: 'tc_cap',
      toolName: 'game.capture',
      content: [
        { type: 'text' as const, text: 'Captured 1280x720 screenshot' },
        { type: 'image' as const, mimeType: 'image/png', data: tinyPngBase64 },
      ],
      isError: false,
      timestamp: 3,
    },
    {
      role: 'toolResult' as const,
      toolCallId: 'tc_info',
      toolName: 'account.coverage',
      content: [{ type: 'text' as const, text: 'Coverage ready' }],
      isError: false,
      timestamp: 4,
    },
  ];

  // allowImages = false MUST still throw PRIVACY_BLOCKED
  assert.throws(
    () => buildWireMessages('sys', conversation, false),
    /PRIVACY_BLOCKED/,
  );

  // allowImages = true keeps contiguous role:'tool' messages first, then appends role:'user' image_url
  const { messages, hasImages } = buildWireMessages('sys', conversation, true);
  assert.equal(hasImages, true);
  assert.deepEqual(
    messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'tool', 'tool', 'user'],
  );
  assert.equal(
    String(messages[3].content).includes('[image omitted in text tool result]'),
    false,
  );
  const followUp = messages[5];
  assert.equal(followUp.role, 'user');
  assert(Array.isArray(followUp.content));
  assert.deepEqual(followUp.content, [
    { type: 'text', text: '[Tool screenshot attachment from game.capture]' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${tinyPngBase64}` } },
  ]);
});

test('BUG #M-1 & #M-2 E2E: autoCompactionEnabled=true preserves active game.capture image into image_url and strips it on the next turn after model reads it', async () => {
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

  const rt = createFgaaAiRuntime({
    gameController: {
      captureCurrentFrame: () => ({
        connectionGeneration: 1,
        displayId: 0,
        orientation: 'landscape',
        gamePackage: 'com.bilibili.fatego',
        screenLocked: false,
        frameFresh: true,
        gameWindowOnlyConfirmed: true,
        currentPage: 'unknown_blocking_overlay',
        frameSignature: 'sig_popup_1',
        screenshot: { mimeType: 'image/png', data: tinyPngBase64 },
        targets: [
          {
            targetId: 'target_close_notice_x',
            semantic: 'dismiss_info_popup',
            label: 'top_right_close_icon',
            unique: true,
            visible: true,
          },
        ],
      }),
      clickTarget: () => ({
        status: 'confirmed',
        observedPageAfter: 'terminal',
      }),
      acquireExclusiveControl: () => true,
      releaseExclusiveControl: () => {},
    },
  });

  const grant = rt.recoveryController.createRecoveryRunGrant({
    runId: 'run_m1m2',
    scope: SCOPE_CN,
    displayId: 0,
    connectionGeneration: 1,
    gamePackage: 'com.bilibili.fatego',
    allowedSemantics: ['dismiss_info_popup'],
  });

  // Verify toPiTools separates compact JSON text from { type: 'image' } block (no base64 inside text!)
  const piTools = rt.orchestrator.registry.toPiTools(['game.capture'], () => ({
    scope: SCOPE_CN,
    sessionScope: 'recovery',
    artifacts: rt.orchestrator.artifacts,
    allowedTools: new Set(['game.capture', 'game.click']),
  }));
  const directPiRes = await piTools[0].execute(
    'tc_direct',
    { grantId: grant.grantId, purpose: 'inspect_popup' },
    undefined,
  );
  assert.equal(directPiRes.content.length, 2);
  assert.equal(directPiRes.content[0].type, 'text');
  assert.equal(
    (directPiRes.content[0] as { type: 'text'; text: string }).text.includes(tinyPngBase64),
    false,
    'raw base64 must NOT be embedded in JSON text payload',
  );
  assert.deepEqual(directPiRes.content[1], {
    type: 'image',
    mimeType: 'image/png',
    data: tinyPngBase64,
  });

  // End-to-end orchestrator run with autoCompactionEnabled: true (default):
  // Turn 1: model calls game.capture
  // Turn 2: model sees active toolResult screenshot via image_url and calls game.click
  // Turn 3: spent Turn-1 game.capture screenshot is stripped by ContextCompactor (use-and-discard!)
  const sentPayloads: HostProxyChatPayload[] = [];
  let step = 0;
  let capturedFrameId = '';
  const transport: HostProxyTransport = {
    chat: async (payload) => {
      sentPayloads.push(structuredClone(payload));
      step += 1;
      if (step === 1) {
        return {
          requestId: payload.requestId,
          providerId: payload.providerId,
          model: payload.model,
          content: '',
          toolCalls: [
            {
              id: 'tc_cap_1',
              name: 'game__capture',
              arguments: JSON.stringify({ grantId: grant.grantId, purpose: 'inspect_popup' }),
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70, known: true },
          durationMs: 10,
          statusCode: 200,
        };
      }
      if (step === 2) {
        const toolMsg = payload.messages.find((m) => m.role === 'tool');
        const firstLine = String(toolMsg?.content ?? '{}').split('\n')[0];
        const parsed = JSON.parse(firstLine) as {
          data?: { frameId?: string };
        };
        capturedFrameId = parsed.data?.frameId ?? '';
        return {
          requestId: payload.requestId,
          providerId: payload.providerId,
          model: payload.model,
          content: '',
          toolCalls: [
            {
              id: 'tc_click_1',
              name: 'game__click',
              arguments: JSON.stringify({
                grantId: grant.grantId,
                frameId: capturedFrameId,
                targetId: 'target_close_notice_x',
                operationId: 'op_m1m2_1',
                purpose: 'dismiss_notice',
              }),
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 80, completionTokens: 25, totalTokens: 105, known: true },
          durationMs: 10,
          statusCode: 200,
        };
      }
      return {
        requestId: payload.requestId,
        providerId: payload.providerId,
        model: payload.model,
        content: '已识别并关闭弹窗，终端已恢复。',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 60, completionTokens: 15, totalTokens: 75, known: true },
        durationMs: 10,
        statusCode: 200,
      };
    },
  };

  const config: AiHostConfig = {
    ...DEFAULT_AI_HOST_CONFIG,
    enabled: true,
    autoCompactionEnabled: true,
    providers: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        models: ['deepseek-flash'],
        allowAccountSummary: false,
        supportsTools: true,
        supportsVision: true,
        hasApiKey: true,
        apiKeyHint: '****9999',
      },
    ],
    plannerModel: { providerId: 'deepseek', model: 'deepseek-flash' },
  };

  const runRes = await rt.orchestrator.run({
    prompt: '请查看当前异常弹窗并安全关闭',
    scope: SCOPE_CN,
    sessionScope: 'recovery',
    config,
    grantedTools: ['game.capture', 'game.click'],
    alwaysExposedTools: ['game.capture', 'game.click'],
    allowImages: true,
    transportForProvider: () => transport,
  });

  assert.equal(runRes.status, 'completed');
  assert.equal(sentPayloads.length, 3);

  const countImageUrls = (payload: HostProxyChatPayload): number =>
    payload.messages.reduce((acc, m) => {
      if (!Array.isArray(m.content)) return acc;
      return acc + m.content.filter((part) => part.type === 'image_url').length;
    }, 0);

  // Request #2 (active turn right after game.capture): image MUST be preserved and delivered as image_url!
  assert.equal(
    countImageUrls(sentPayloads[1]),
    1,
    'Active unread game.capture toolResult image must survive ContextCompactor and reach image_url',
  );
  // Request #3 (subsequent turn after model consumed screenshot and ran game.click): old image MUST be stripped!
  assert.equal(
    countImageUrls(sentPayloads[2]),
    0,
    'Spent historical game.capture image must be stripped on subsequent turns (use-and-discard)',
  );
  assert.equal(
    runRes.auditEntries[1].includedImages,
    true,
    'Audit entry for Turn 2 must record includedImages=true',
  );
  assert.equal(
    runRes.auditEntries[2].includedImages,
    false,
    'Audit entry for Turn 3 must record includedImages=false after use-and-discard strip',
  );
});

test('A3-1: queryChaldeaDualRegion awaits async getDataFreshness cleanly', async () => {
  const provider: ChaldeaDataProvider = {
    isWindowBound: () => true,
    getDataFreshness: async () => ({ downloaded: true, stale: false }),
    queryCatalog: async (q) => ({
      kind: q.kind,
      region: q.region,
      dataVersion: 20261222,
      entries: [
        {
          id: 504500,
          name: '阿尔托莉雅·卡斯特',
          originalName: 'アルトリア・キャスター',
          rarity: 5,
          cost: 16,
          classId: 5,
        },
      ],
    }),
  };
  const lookup = await queryChaldeaDualRegion(provider, {
    kind: 'servant',
    activeRegion: 'CN',
    search: '术呆',
  });
  assert.equal(lookup.alignedEntities.length, 1);
  assert.equal(lookup.byRegion.CN?.status, 'ok');
});

test('A3-a wiring: quest.inspect consumes farmingQuests[].waves enemy HP/className/traits into QuestRef', async () => {
  const rt = createFgaaAiRuntime({
    plannerDataset: {
      events: [],
      permanentQuests: [
        {
          questId: 93000001,
          phase: 3,
          name: '冬木 未确认坐标X-A',
          apCost: 3,
          sampleCount: 1000,
          dropsPerRun: { bone: 0.5 },
          repeatable: true,
          routeSupported: true,
          waves: [
            {
              wave: 1,
              enemies: [
                { name: '骷髅兵', hp: 1850, className: 'Saber', traits: ['undead', 'humanoid'] },
              ],
            },
            {
              wave: 2,
              enemies: [
                { name: '骷髅兵·强化', hp: 3200, className: 'Archer', traits: ['undead'] },
              ],
            },
          ],
        },
      ],
      dataVersion: '2026.12.22',
    },
  });

  const res = await rt.orchestrator.registry.invoke(
    'quest.inspect',
    { questId: 93000001, phase: 3 },
    {
      scope: SCOPE_CN,
      sessionScope: 'chat',
      allowedTools: new Set(['quest.inspect']),
      allowNetworkPublicRead: false,
      artifacts: rt.orchestrator.artifacts,
    },
  );
  assert.equal(res.status, 'ok');
  assert(res.artifactRef?.startsWith('art_questref_'));
  const art = rt.orchestrator.artifacts.get<{ waves: Array<{ wave: number; enemies: Array<{ hp: number; className: string; traits?: string[] }> }> }>(
    res.artifactRef!,
    SCOPE_CN,
  );
  assert.equal(art.data.waves.length, 2);
  assert.equal(art.data.waves[0].enemies[0].hp, 1850);
  assert.equal(art.data.waves[0].enemies[0].className, 'Saber');
  assert.deepEqual(art.data.waves[0].enemies[0].traits, ['undead', 'humanoid']);
  assert.equal(art.data.waves[1].enemies[0].hp, 3200);
});

// ============================================================================
// A3-2: Large Tool Output Compaction (calendar.search, catalog.resolve, web.find)
// ============================================================================

test('A3-2: calendar.search defaults to concise summary + limit 15 + fromDate/toDate filter', async () => {
  const manyEvents: EventScheduleItem[] = Array.from({ length: 39 }, (_, i) => ({
    eventId: `ev_${i + 1}`,
    region: 'CN',
    name: `测试活动 ${i + 1}`,
    startAt: `2026-${String(Math.floor(i / 4) + 1).padStart(2, '0')}-05T00:00:00Z`,
    endAt: `2026-${String(Math.floor(i / 4) + 1).padStart(2, '0')}-20T00:00:00Z`,
    confidence: 'confirmed_region',
    sourceRef: `chaldea:ev_${i + 1}`,
    dataVersion: '2026.12',
    checkedAt: '2026-01-01T00:00:00Z',
    shopItems: Array.from({ length: 20 }, (_, j) => ({
      itemId: `mat_${j}`,
      name: `素材${j}`,
      quantity: 20,
    })),
    farmingQuests: Array.from({ length: 12 }, (_, k) => ({
      questId: 94000000 + i * 100 + k,
      phase: 1,
      name: `周回本 ${k}`,
      apCost: 40,
      sampleCount: 1000,
      dropsPerRun: { mat_0: 0.8 },
      repeatable: true,
      routeSupported: false,
    })),
  }));

  const rt = createFgaaAiRuntime({
    plannerDataset: {
      events: manyEvents,
      permanentQuests: [],
      dataVersion: '2026.12',
      nowIso: () => '2026-01-01T00:00:00Z',
    },
  });
  const ctx = {
    scope: SCOPE_CN,
    sessionScope: 'chat' as const,
    allowedTools: new Set(['calendar.search']),
    allowNetworkPublicRead: false,
    artifacts: rt.orchestrator.artifacts,
  };

  const compactRes = await rt.orchestrator.registry.invoke('calendar.search', {}, ctx);
  assert.equal(compactRes.status, 'ok');
  const data = compactRes.data as {
    totalMatched: number;
    returnedCount: number;
    truncated: boolean;
    events: Array<Record<string, unknown>>;
  };
  assert.equal(data.totalMatched, 39);
  assert.equal(data.returnedCount, 15);
  assert.equal(data.truncated, true);
  assert.equal(data.events.length, 15);
  assert.equal('shopItems' in data.events[0], false, 'compact projection must omit full shopItems array');
  assert.equal(data.events[0].shopItemCount, 20);
  assert.equal(data.events[0].farmingQuestCount, 12);

  const filteredRes = await rt.orchestrator.registry.invoke(
    'calendar.search',
    { fromDate: '2026-03-01', toDate: '2026-03-31', limit: 10 },
    ctx,
  );
  const filteredData = filteredRes.data as { events: Array<{ eventId: string }> };
  assert.equal(filteredData.events.length, 4);
});

test('A3-2b: calendar.search excludes permanent events by default, surfaces farmingHighlights across horizon, and supports region override', async () => {
  const cnEvents: EventScheduleItem[] = [
    ...Array.from({ length: 20 }, (_, i) => ({
      eventId: `perm_${i}`,
      region: 'CN',
      name: `常驻关卡 ${i}`,
      startAt: `2024-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
      endAt: '2030-12-31T23:59:59Z',
      isPermanent: true,
      eventTags: ['permanent'],
      confidence: 'inferred_other_region' as const,
      sourceRef: `chaldea:perm_${i}`,
      dataVersion: '2026.12',
      checkedAt: '2026-12-22T00:00:00Z',
      shopItems: [],
      farmingQuests: [],
    })),
    ...Array.from({ length: 16 }, (_, i) => ({
      eventId: `timed_${i}`,
      region: 'CN',
      name: `常规活动 ${i}`,
      startAt: `2027-${String(Math.floor(i / 2) + 1).padStart(2, '0')}-05T00:00:00Z`,
      endAt: `2027-${String(Math.floor(i / 2) + 1).padStart(2, '0')}-20T00:00:00Z`,
      isPermanent: false,
      eventTags: ['point'],
      confidence: 'inferred_other_region' as const,
      sourceRef: `chaldea:timed_${i}`,
      dataVersion: '2026.12',
      checkedAt: '2026-12-22T00:00:00Z',
      shopItems: [],
      farmingQuests: [],
    })),
    {
      eventId: 'ev_lottery_2027',
      region: 'CN',
      name: '清丽之夜犹如飘渺烟雪',
      startAt: '2027-12-17T00:00:00Z',
      endAt: '2027-12-31T00:00:00Z',
      jpStartAt: '2026-12-17T00:00:00Z',
      isPermanent: false,
      eventTags: ['lottery'],
      lotteryMaterials: ['世界树之种', '虚影之尘'],
      confidence: 'inferred_other_region',
      sourceRef: 'chaldea:80646',
      dataVersion: '2026.12',
      checkedAt: '2026-12-22T00:00:00Z',
      shopItems: [],
      farmingQuests: [],
    },
  ];
  const jpEvents: EventScheduleItem[] = [
    {
      eventId: 'jp_live_xmas',
      region: 'JP',
      name: '清麗の夜は仄かな淡雪のようで',
      startAt: '2026-12-17T00:00:00Z',
      endAt: '2026-12-31T00:00:00Z',
      isPermanent: false,
      eventTags: ['lottery'],
      lotteryMaterials: ['世界树之种'],
      confidence: 'confirmed_region',
      sourceRef: 'chaldea:80646',
      dataVersion: '2026.12',
      checkedAt: '2026-12-22T00:00:00Z',
      shopItems: [],
      farmingQuests: [],
    },
  ];

  const rt = createFgaaAiRuntime({
    plannerDataset: {
      events: [],
      permanentQuests: [],
      dataVersion: '2026.12',
      nowIso: () => '2026-12-23T00:00:00Z',
    },
    plannerDatasetProvider: async (region) => ({
      events: region === 'JP' ? jpEvents : cnEvents,
      permanentQuests: [],
      dataVersion: '2026.12',
      nowIso: () => '2026-12-23T00:00:00Z',
    }),
  });
  const ctx = {
    scope: SCOPE_CN,
    sessionScope: 'chat' as const,
    allowedTools: new Set(['calendar.search']),
    allowNetworkPublicRead: false,
    artifacts: rt.orchestrator.artifacts,
  };

  // Default call omits 20 permanent entries, returns first 15 timed events, and surfaces Dec lottery in farmingHighlights
  const res = await rt.orchestrator.registry.invoke('calendar.search', {}, ctx);
  assert.equal(res.status, 'ok');
  const d = res.data as {
    totalMatched: number;
    returnedCount: number;
    omittedPermanentCount: number;
    farmingHighlights: Array<{ eventId: string; lotteryMaterials?: string[] }>;
    events: Array<{ eventId: string }>;
  };
  assert.equal(d.omittedPermanentCount, 20);
  assert.equal(d.totalMatched, 17);
  assert.equal(d.returnedCount, 15);
  assert.equal(d.events.every((e) => !e.eventId.startsWith('perm_')), true);
  assert.equal(d.farmingHighlights.some((h) => h.eventId === 'ev_lottery_2027'), true);
  assert.deepEqual(d.farmingHighlights[0].lotteryMaterials, ['世界树之种', '虚影之尘']);

  // includePermanent=true includes permanent entries
  const withPerm = await rt.orchestrator.registry.invoke(
    'calendar.search',
    { includePermanent: true, limit: 50 },
    ctx,
  );
  assert.equal((withPerm.data as { totalMatched: number }).totalMatched, 37);

  // Explicit region='JP' + onlyToday=true queries JP live event directly
  const jpRes = await rt.orchestrator.registry.invoke(
    'calendar.search',
    { region: 'JP', onlyToday: true },
    ctx,
  );
  const jpData = jpRes.data as { region: string; events: Array<{ eventId: string }> };
  assert.equal(jpData.region, 'JP');
  assert.equal(jpData.events.length, 1);
  assert.equal(jpData.events[0].eventId, 'jp_live_xmas');
});

test('A3-2c: calendar.search surfaces permanent-chapter live raids (Final Chapter) ahead of later events with raidStartLocal and raidBosses', async () => {
  const cnEvents: EventScheduleItem[] = [
    {
      eventId: '80593',
      region: 'CN',
      name: '终章',
      startAt: '2026-12-20T09:00:00Z',
      endAt: '2030-12-31T15:00:00Z',
      raidStartAt: '2026-12-23T09:00:00Z',
      raidQuestCount: 48,
      raidBosses: ['大蛇·冰封领域', '阔边帽·启示录', 'Ｍ·光谱'],
      isPermanent: true,
      eventTags: ['raid', 'permanent'],
      confidence: 'inferred_other_region',
      sourceRef: 'chaldea:80593',
      dataVersion: '2026.12',
      checkedAt: '2026-12-23T00:00:00Z',
      shopItems: [],
      farmingQuests: [],
    },
    {
      eventId: '80584',
      region: 'CN',
      name: '冠位戴冠战：Archer',
      startAt: '2026-11-14T09:00:00Z',
      endAt: '2030-12-31T15:00:00Z',
      isPermanent: true,
      eventTags: ['grand_duel', 'permanent'],
      confidence: 'inferred_other_region',
      sourceRef: 'chaldea:80584',
      dataVersion: '2026.12',
      checkedAt: '2026-12-23T00:00:00Z',
      shopItems: [],
      farmingQuests: [],
    },
    {
      eventId: '80608',
      region: 'CN',
      name: '剽灭十字前线 安条克',
      startAt: '2027-04-25T11:00:00Z',
      endAt: '2027-05-16T03:59:00Z',
      raidStartAt: '2027-04-29T09:00:00Z',
      raidQuestCount: 6,
      isPermanent: false,
      eventTags: ['raid'],
      confidence: 'inferred_other_region',
      sourceRef: 'chaldea:80608',
      dataVersion: '2026.12',
      checkedAt: '2026-12-23T00:00:00Z',
      shopItems: [],
      farmingQuests: [],
    },
  ];

  const rt = createFgaaAiRuntime({
    plannerDataset: {
      events: cnEvents,
      permanentQuests: [],
      dataVersion: '2026.12',
      nowIso: () => '2026-12-23T02:00:00Z', // 2026-12-23 10:00 UTC+8
    },
  });
  const ctx = {
    scope: SCOPE_CN,
    sessionScope: 'chat' as const,
    allowedTools: new Set(['calendar.search']),
    allowNetworkPublicRead: false,
    artifacts: rt.orchestrator.artifacts,
  };

  const res = await rt.orchestrator.registry.invoke('calendar.search', {}, ctx);
  assert.equal(res.status, 'ok');
  const d = res.data as {
    omittedPermanentCount: number;
    farmingHighlights: Array<{
      eventId: string;
      raidStartLocal?: string;
      raidQuestCount?: number;
      raidBosses?: string[];
      raidPhaseNote?: string;
    }>;
    events: Array<{ eventId: string }>;
  };
  assert.equal(d.omittedPermanentCount, 1, 'pure permanent event 80584 still omitted by default');
  assert.equal(d.events[0].eventId, '80593', 'Final Chapter raid opening today afternoon ranks first');
  assert.equal(d.farmingHighlights[0].eventId, '80593');
  assert.equal(d.farmingHighlights[0].raidStartLocal, '2026-12-23 17:00 (UTC+8)');
  assert.equal(d.farmingHighlights[0].raidQuestCount, 48);
  assert.deepEqual(d.farmingHighlights[0].raidBosses, ['大蛇·冰封领域', '阔边帽·启示录', 'Ｍ·光谱']);
  assert.equal(Boolean(d.farmingHighlights[0].raidPhaseNote), true);
});

test('A3-2: catalog.resolve multi-candidate disambiguation omits full skill/NP payloads', async () => {
  const provider: ChaldeaDataProvider = {
    isWindowBound: () => true,
    getDataFreshness: () => ({ downloaded: true, stale: false }),
    queryCatalog: async (q) => ({
      kind: q.kind,
      region: q.region,
      dataVersion: 20261222,
      entries: [
        {
          id: 100500,
          name: '尼禄·克劳狄乌斯',
          originalName: 'ネロ・クラウディウス',
          rarity: 4,
          cost: 12,
          classId: 1,
          skillChoices: [
            { slot: 1, name: '头痛', detail: 'A'.repeat(2000), strengthStatus: 1 },
          ],
          npChoices: [{ name: '童女讴歌的荣华帝政', detail: 'B'.repeat(2000), strengthStatus: 1 }],
        },
        {
          id: 100600,
          name: '尼禄〔花嫁〕',
          originalName: 'ネロ・クラウディウス〔ブライド〕',
          rarity: 5,
          cost: 16,
          classId: 1,
          skillChoices: [
            { slot: 1, name: '予天之星', detail: 'C'.repeat(2000), strengthStatus: 1 },
          ],
        },
      ],
    }),
  };

  const rt = createFgaaAiRuntime({ chaldeaProvider: provider });
  const res = await rt.orchestrator.registry.invoke(
    'catalog.resolve',
    { query: '尼禄', kind: 'servant' },
    {
      scope: SCOPE_CN,
      sessionScope: 'chat',
      allowedTools: new Set(['catalog.resolve']),
      allowNetworkPublicRead: false,
      artifacts: rt.orchestrator.artifacts,
    },
  );
  assert.equal(res.status, 'incomplete');
  const serialized = JSON.stringify(res.data);
  assert.equal(serialized.includes('AAAA'), false, 'multi-candidate payload must strip bulky skill details');
  const data = res.data as {
    ambiguous: boolean;
    candidates: Array<{ id: number; name: string; className?: string; rarity?: number; aliases: string[] }>;
  };
  assert.equal(data.ambiguous, true);
  assert.equal(data.candidates.length, 2);
  assert.equal(data.candidates[0].className, 'Saber');
  assert.equal(data.candidates[0].rarity, 4);
  assert(data.candidates[0].aliases.includes('ネロ・クラウディウス'));
});

test('A3-2: compactWebFindOutput caps excerpt length (~240 chars centered on keyword) and match count', () => {
  const longText = `${'前文铺垫'.repeat(80)}兑换截止时间为2026年5月17日 13:59${'后续说明'.repeat(80)}`;
  const raw: WebFindOutput = {
    docId: 'doc_wiki_1',
    version: 1,
    contentHash: 'abc',
    finalUrl: 'https://fgo.wiki/w/event',
    keyword: '兑换截止',
    paragraphMatches: Array.from({ length: 15 }, (_, idx) => ({
      locationRef: `p:${idx}`,
      paragraphIndex: idx,
      heading: '活动时间',
      matchedText: longText,
      contextBefore: ['X'.repeat(400)],
      contextAfter: ['Y'.repeat(400)],
    })),
    tableMatches: Array.from({ length: 10 }, (_, idx) => ({
      locationRef: `t:${idx}`,
      tableIndex: 0,
      rowIndex: idx,
      headers: ['列1', '列2'],
      row: ['Z'.repeat(200), '值2'],
    })),
    note: 'found 15 paragraph matches',
  };

  const compacted = compactWebFindOutput(raw);
  assert.equal(compacted.truncated, true);
  assert.equal(compacted.totalParagraphMatches, 15);
  assert.equal(compacted.totalTableMatches, 10);
  assert.equal(compacted.paragraphMatches.length, 8);
  assert.equal(compacted.tableMatches.length, 6);
  assert(
    compacted.paragraphMatches[0].matchedText.length <= 240,
    `expected <= 240 chars, got ${compacted.paragraphMatches[0].matchedText.length}`,
  );
  assert(
    compacted.paragraphMatches[0].matchedText.includes('兑换截止'),
    'keyword must remain centered inside clipped excerpt',
  );
  assert(compacted.paragraphMatches[0].contextBefore[0].length <= 160);
  assert(compacted.tableMatches[0].row[0].length <= 80);
});

// ============================================================================
// A3-3: compareFarmingRoutes Rollup Self-Consistency
// ============================================================================

test('A3-3: compareFarmingRoutes totals equal step sums across farm_now, wait_event, and hybrid', () => {
  const compared = compareFarmingRoutes({
    nowIso: '2026-05-01T00:00:00Z',
    demands: [
      { itemId: 'bone', name: '凶骨', deficit: 30 },
      { itemId: 'proof', name: '英雄之证', deficit: 20 },
    ],
    permanentQuests: [
      {
        questId: 93000001,
        phase: 3,
        name: '冬木 X-A',
        apCost: 3,
        sampleCount: 5000,
        dropsPerRun: { bone: 0.5 },
        repeatable: true,
        routeSupported: true,
      },
      {
        questId: 93000101,
        phase: 3,
        name: '奥尔良 玛赛',
        apCost: 7,
        sampleCount: 3000,
        dropsPerRun: { proof: 0.4 },
        repeatable: true,
        routeSupported: false,
      },
    ],
    events: [
      {
        eventId: 'ev_near',
        region: 'CN',
        name: '近期商店活动',
        startAt: '2026-05-10T00:00:00Z',
        endAt: '2026-05-24T00:00:00Z',
        confidence: 'confirmed_region',
        sourceRef: 'chaldea:ev_near',
        dataVersion: '2026.05',
        checkedAt: '2026-05-01T00:00:00Z',
        shopItems: [{ itemId: 'bone', name: '凶骨', quantity: 20 }],
        farmingQuests: [],
      },
      {
        eventId: 'ev_far',
        region: 'CN',
        name: '远期无限池',
        startAt: '2026-08-20T00:00:00Z',
        endAt: '2026-09-03T00:00:00Z',
        confidence: 'inferred_other_region',
        sourceRef: 'chaldea:ev_far',
        dataVersion: '2026.05',
        checkedAt: '2026-05-01T00:00:00Z',
        shopItems: [{ itemId: 'proof', name: '英雄之证', quantity: 20 }],
        farmingQuests: [],
      },
    ],
  });

  assert.equal(compared.options.length, 3);
  for (const option of compared.options) {
    const sumRuns = option.steps.reduce((acc, s) => acc + s.runs, 0);
    const sumAp = option.steps.reduce((acc, s) => acc + s.ap, 0);
    assert.equal(
      option.estimatedRuns,
      sumRuns,
      `${option.strategy} estimatedRuns (${option.estimatedRuns}) must match step sum (${sumRuns})`,
    );
    assert.equal(
      option.estimatedAp,
      sumAp,
      `${option.strategy} estimatedAp (${option.estimatedAp}) must match step sum (${sumAp})`,
    );
  }
});

// ============================================================================
// A3-4: Frontend reasoning_content Passthrough
// ============================================================================

test('A3-4: reasoning_delta and reasoningContent pass through stream, orchestrator, chat store, and multi-turn tool wire payloads', async () => {
  const capturedPayloads: HostProxyChatPayload[] = [];
  let callIndex = 0;

  const transport: HostProxyTransport = {
    chat: async (payload) => {
      capturedPayloads.push(structuredClone(payload));
      return {
        requestId: payload.requestId,
        providerId: payload.providerId,
        model: payload.model,
        content: 'fallback',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, known: true },
        durationMs: 10,
        statusCode: 200,
      };
    },
    chatStream: async (payload, onChunk) => {
      capturedPayloads.push(structuredClone(payload));
      callIndex += 1;
      if (callIndex === 1) {
        onChunk({
          requestId: payload.requestId,
          type: 'reasoning_delta',
          text: 'Step 1: inspect tool catalog. ',
        });
        return {
          requestId: payload.requestId,
          providerId: payload.providerId,
          model: payload.model,
          content: '',
          reasoningContent: 'Step 1: inspect tool catalog. ',
          toolCalls: [{ id: 'tc_1', name: 'skills__find', arguments: JSON.stringify({ query: 'battle' }) }],
          finishReason: 'tool_calls',
          usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35, known: true },
          durationMs: 15,
          statusCode: 200,
        };
      }
      onChunk({
        requestId: payload.requestId,
        kind: 'reasoning_delta',
        text: 'Step 2: synthesize final reply.',
      });
      onChunk({
        requestId: payload.requestId,
        kind: 'text_delta',
        text: '最终回复内容',
      });
      return {
        requestId: payload.requestId,
        providerId: payload.providerId,
        model: payload.model,
        content: '最终回复内容',
        reasoningContent: 'Step 2: synthesize final reply.',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50, known: true },
        durationMs: 12,
        statusCode: 200,
      };
    },
  };

  const orch = new FgaaAiOrchestrator();
  const thinkingDeltas: string[] = [];
  const config: AiHostConfig = {
    ...DEFAULT_AI_HOST_CONFIG,
    enabled: true,
    providers: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-reasoner',
        models: ['deepseek-reasoner'],
        allowAccountSummary: false,
        supportsTools: true,
        supportsVision: false,
        hasApiKey: true,
      },
    ],
    plannerModel: { providerId: 'deepseek', model: 'deepseek-reasoner' },
  };

  const result = await orch.run({
    prompt: '帮我查一下可用的战斗校验技能',
    scope: SCOPE_CN,
    config,
    grantedTools: ['skills.find', 'skills.open'],
    transportForProvider: () => transport,
    onEvent: (evt) => {
      if (evt.type === 'message_update' && evt.assistantMessageEvent?.type === 'thinking_delta') {
        thinkingDeltas.push(evt.assistantMessageEvent.delta);
      }
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.finalText, '最终回复内容');
  assert.equal(result.reasoningContent, 'Step 2: synthesize final reply.');
  assert(thinkingDeltas.some((d) => d.includes('Step 1')));
  assert(thinkingDeltas.some((d) => d.includes('Step 2')));

  // Second turn wire payload MUST forward the assistant's turn-1 reasoning_content alongside tool_calls!
  assert.equal(capturedPayloads.length, 2);
  const assistantTurn1 = capturedPayloads[1].messages.find((m) => m.role === 'assistant');
  assert.ok(assistantTurn1, 'Turn 2 must contain Turn 1 assistant message');
  assert.equal(assistantTurn1.reasoning_content, 'Step 1: inspect tool catalog. ');

  const sessions = new ChatSessionStore();
  const sess = sessions.createSession({ scope: SCOPE_CN, firstPromptTitle: 'reasoning test' });
  const u = sessions.appendMessage(sess.sessionId, { parentId: null, role: 'user', content: 'hi' });
  const a = sessions.appendMessage(sess.sessionId, {
    parentId: u.id,
    role: 'assistant',
    content: '',
    runId: 'run_r1',
    status: 'streaming',
  });
  assert.equal(sessions.routeReasoningDelta('run_r1', 'chain-of-thought '), true);
  assert.equal(sessions.routeStreamDelta('run_r1', 'answer'), true);
  const thread = sessions.getActiveThread(sess.sessionId);
  assert.equal(thread.find((t) => t.node.id === a.id)?.node.reasoningContent, 'chain-of-thought ');
  assert.equal(typeof createHostProxyStreamFn, 'function');
});

// ============================================================================
// A3-5: SandboxWorkspaceManager Reactive State / Partial Accept / Rollback
// ============================================================================

test('A3-5: SandboxWorkspaceManager reactive list/subscribe + dependency validation + rollback', () => {
  const mgr = new SandboxWorkspaceManager();
  let notifications = 0;
  const unsub = mgr.subscribe(() => {
    notifications += 1;
  });

  const ws = mgr.create({
    scope: SCOPE_CN,
    targetId: 'party_90pp',
    baselineVersion: 'v1',
    baseline: { mysticCode: 'chaldea', wave1: { s1: false } },
  });
  assert.equal(mgr.listWorkspaces(SCOPE_CN).length, 1);

  const cand = mgr.addCandidate(ws.workspaceId, SCOPE_CN, {
    label: '换决战服并调整1面技能',
    draft: { mysticCode: 'decisive', wave1: { s1: true } },
    operations: [
      {
        opId: 'op_mc',
        path: 'mysticCode',
        label: '切换御主礼装为决战服',
        category: 'member',
        before: 'chaldea',
        after: 'decisive',
      },
      {
        opId: 'op_s1',
        path: 'wave1.s1',
        label: '1面开启决战服增伤',
        category: 'skill',
        before: false,
        after: true,
        dependsOn: ['op_mc'],
      },
    ],
    metrics: { turns: 3, minDamage: 240000, unverifiedItems: [] },
  });

  const blocked = mgr.applyCandidate({
    workspaceId: ws.workspaceId,
    scope: SCOPE_CN,
    candidateId: cand.candidateId,
    currentLiveBaselineVersion: 'v1',
    selectedOpIds: ['op_s1'],
  });
  assert.equal(blocked.ok, false);

  const applied = mgr.applyCandidate({
    workspaceId: ws.workspaceId,
    scope: SCOPE_CN,
    candidateId: cand.candidateId,
    currentLiveBaselineVersion: 'v1',
    selectedOpIds: ['op_mc', 'op_s1'],
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.newVersion, 2);
  assert.equal(mgr.get(ws.workspaceId, SCOPE_CN).baseline.mysticCode, 'decisive');

  const rolled = mgr.restoreHistoryVersion(ws.workspaceId, SCOPE_CN, 1);
  assert.equal(rolled.ok, true);
  assert.equal(mgr.get(ws.workspaceId, SCOPE_CN).baseline.mysticCode, 'chaldea');
  assert(notifications >= 4);
  unsub();
});

// ============================================================================
// A3-6: AccountScan Writeback & DailyAutomationManager Production Wiring
// ============================================================================

test('A3-6: AccountScan report parsing, read-only enforcement, pending edits, and snapshot writeback', () => {
  const param = buildAccountScanTaskParams({ scope: 'materials', region: 'CN', maxScreens: 6 });
  assert.equal(param.protocol, 1);
  assert.equal(param.mode, 'AccountScan');
  assert.equal(param.server, 'Cn');
  assert.equal(param.launcher.scope, 'materials');
  assert.equal(param.launcher.maxScreens, 6);
  assert.equal(param.launcher.autoNavigate, true);

  const mockRun: RuntimeRun = {
    runId: '11111111-2222-3333-4444-555555555555',
    taskId: 'account_scan',
    mode: 'AccountScan',
    nativeTaskId: 1,
    sequence: 3,
    status: 'completed',
    details: {
      accountScan: {
        scope: 'materials',
        category: 'MATERIALS',
        server: 'Cn',
        region: 'cn',
        stopReason: 'END_OF_LIST',
        scannedScreens: 2,
        readOnlyEnforced: true,
        tapsEmitted: 0,
        swipesEmitted: 1,
        verifiedRows: [
          {
            rowKey: 'mat_bone',
            entityId: 6501,
            displayName: '凶骨',
            confidence: 0.98,
            fields: { quantity: 128 },
          },
        ],
        pendingReviewRows: [
          {
            rowKey: 'mat_proof',
            entityId: 6503,
            displayName: '英雄之证',
            confidence: 0.61,
            fields: { quantity: null },
          },
        ],
      },
    },
    messages: [],
    incomplete: false,
  };

  const reviewStore = new AccountScanReviewStore();
  const staged = reviewStore.ingestRuntimeRun(mockRun, SCOPE_CN);
  assert.ok(staged);
  assert.equal(staged.verifiedRows.length, 1);
  assert.equal(staged.pendingReviewRows.length, 1);
  assert.equal(reviewStore.ingestRuntimeRun(mockRun, SCOPE_CN), null);

  const snapshots = new AccountSnapshotStore();
  const artifacts = new ArtifactStore();
  const unsafeRes = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: { ...staged, tapsEmitted: 1 },
  });
  assert.equal(unsafeRes.ok, false);
  assert(unsafeRes.reason?.includes('READ_ONLY_VIOLATION'));

  const okRes = reviewStore.confirmApply({
    draftId: staged.draftId,
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    acceptedPendingRowKeys: ['mat_proof'],
    editedFieldsByRowKey: { mat_proof: { quantity: 77 } },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.appliedVerifiedCount, 1);
  assert.equal(okRes.appliedPendingCount, 1);
  assert(okRes.artifactRef?.startsWith('art_accountsnapshot_'));

  const snap = snapshots.getOrCreate(SCOPE_CN);
  assert.equal(snap.inventory['6501']?.quantity, 128);
  assert.equal(snap.inventory['6503']?.quantity, 77);
  assert.equal(snap.inventory['6503']?.meta.manuallyCorrected, true);
  assert.ok(parseAccountScanRunReport(mockRun, SCOPE_CN));
});

test('A3-6: DailyAutomationManager auto-registers mapped routes and deduplicates RuntimeRun settlements', () => {
  const rt = createFgaaAiRuntime();
  assert(rt.dailyManager.listRoutes().length >= DEFAULT_MAPPED_NAVIGATION_ROUTES.length);
  const fuyuki = rt.dailyManager.getRoute('CN/93000001/3');
  assert.equal(fuyuki?.autoNavSupported, true);
  assert.equal(fuyuki?.apCost, 3);

  const battleRun: RuntimeRun = {
    runId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    taskId: 'battle_fuyuki',
    mode: 'Battle',
    nativeTaskId: 2,
    sequence: 5,
    status: 'completed',
    details: {
      questId: 93000001,
      phase: 3,
      battle: {
        runs: 3,
        refills: 0,
        totalTimeMs: 120000,
        materials: { bone: 2 },
      },
    },
    messages: [],
    incomplete: false,
  };

  assert.equal(rt.dailyManager.ingestRuntimeRunSettlement(battleRun, SCOPE_CN), true);
  assert.equal(rt.dailyManager.ingestRuntimeRunSettlement(battleRun, SCOPE_CN), false);

  const review = rt.dailyManager.reviewRuns({
    scope: SCOPE_CN,
    questKey: 'CN/93000001/3',
    targetItemId: 'bone',
  });
  assert.equal(review.totalRuns, 1);
  assert.equal(review.totalDrops.bone, 2);
  assert.equal(review.avgDurationMs, 120000);
  assert.ok(new DailyAutomationManager());
});

// ============================================================================
// 5-Locale i18n Completeness Check
// ============================================================================

test('5-locale i18n completeness for sandbox, accountScan, reasoning, and navOta', () => {
  for (const bundle of [aiZhCN, aiEnUS, aiZhTW, aiJaJP, aiKoKR]) {
    assert.ok(bundle.ai.sandbox.workspaceHeader);
    assert.ok(bundle.ai.sandbox.acceptAll);
    assert.ok(bundle.ai.sandbox.rollback);
    assert.ok(bundle.ai.accountScan.title);
    assert.ok(bundle.ai.accountScan.confirmWriteback);
    assert.ok(bundle.ai.reasoning.summary);
    assert.ok(bundle.ai.settings.visionSupported);
    assert.ok(bundle.ai.settings.visionUnsupported);
  }
  for (const bundle of [coreUiZhCN, coreUiEnUS, coreUiZhTW, coreUiJaJP, coreUiKoKR]) {
    assert.ok(bundle.navOta.sectionTitle);
    assert.ok(bundle.navOta.checkAndInstall);
    assert.ok(bundle.navOta.rollback);
  }
});
