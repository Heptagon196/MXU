import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const mxuRoot = resolve(__dirname, '../..');
const bundlePath = resolve(
  mxuRoot,
  'src-tauri/gen/android/app/src/main/assets/pi-headless/fgaa-pi-headless.js',
);

interface StepHostCall {
  callId: string;
  kind: 'llm_chat' | 'capture_frame' | 'click_target' | 'record_event';
  payload: Record<string, unknown>;
}

interface StepResponse {
  status: 'awaiting_host' | 'completed' | 'cancelled' | 'failed';
  sessionId: string;
  runId: string;
  stepIndex?: number;
  hostCall?: StepHostCall;
  incidentId?: string;
  outcome?: string;
  actionsExecuted?: number;
  toolCallsCount?: number;
  modelCallsCount?: number;
  assistantSummary?: string;
  errorCode?: string;
  errorMessage?: string;
  events?: Array<{ seq: number; ts: string; kind: string; detail: Record<string, unknown> }>;
}

interface BareSandboxHandle {
  ctx: vm.Context;
  loadMs: number;
  ping(): Record<string, unknown>;
  startRecoverySession(request: Record<string, unknown>): Promise<StepResponse>;
  resumeHostCall(
    sessionId: string,
    callId: string,
    result: { ok: boolean; data?: unknown; error?: string },
  ): Promise<StepResponse>;
  cancelSession(sessionId: string, reason: string): StepResponse;
  getSessionState(sessionId: string): Record<string, unknown>;
}

/**
 * Creates a strictly stripped ECMAScript-only V8 vm.Context that mirrors Android's
 * androidx.javascriptengine JavaScriptIsolate: zero DOM, zero browser globals, zero Node globals.
 */
function createBareHeadlessSandbox(): BareSandboxHandle {
  assert.equal(existsSync(bundlePath), true, `Missing headless bundle at ${bundlePath}`);
  const bundleCode = readFileSync(bundlePath, 'utf8');

  const ctx = vm.createContext(Object.create(null));
  // Strip V8's default console as well so even missing-console isolates are verified
  vm.runInContext('try { delete globalThis.console; } catch { globalThis.console = undefined; }', ctx);

  // Verify the fresh VM context genuinely has NO browser/Node host globals prior to loading bundle
  const preCheck = vm.runInContext(
    `JSON.stringify({
      window: typeof window,
      document: typeof document,
      fetch: typeof fetch,
      setTimeout: typeof setTimeout,
      process: typeof process,
      Buffer: typeof Buffer,
      crypto: typeof crypto,
      AbortController: typeof AbortController,
      TextEncoder: typeof TextEncoder,
      structuredClone: typeof structuredClone,
      performance: typeof performance,
      console: typeof console
    })`,
    ctx,
  ) as string;
  const preGlobals = JSON.parse(preCheck) as Record<string, string>;
  for (const [name, typeOfValue] of Object.entries(preGlobals)) {
    assert.equal(
      typeOfValue,
      'undefined',
      `Expected bare VM sandbox to omit "${name}", got "${typeOfValue}"`,
    );
  }

  const startedAt = performance.now();
  vm.runInContext(bundleCode, ctx, { filename: 'fgaa-pi-headless.js' });
  const loadMs = performance.now() - startedAt;

  const evalJson = (expr: string): unknown => {
    const raw = vm.runInContext(expr, ctx) as string;
    assert.equal(typeof raw, 'string', `Expected JSON string return from ${expr}`);
    return JSON.parse(raw);
  };

  const evalAsyncJson = async (expr: string): Promise<StepResponse> => {
    const promise = vm.runInContext(expr, ctx) as Promise<string>;
    const raw = await promise;
    assert.equal(typeof raw, 'string', `Expected Promise<string> return from ${expr}`);
    return JSON.parse(raw) as StepResponse;
  };

  return {
    ctx,
    loadMs,
    ping() {
      return evalJson('globalThis.__FGAA_HEADLESS_PI__.ping()') as Record<string, unknown>;
    },
    startRecoverySession(request) {
      return evalAsyncJson(
        `globalThis.__FGAA_HEADLESS_PI__.startRecoverySession(${JSON.stringify(JSON.stringify(request))})`,
      );
    },
    resumeHostCall(sessionId, callId, result) {
      return evalAsyncJson(
        `globalThis.__FGAA_HEADLESS_PI__.resumeHostCall(${JSON.stringify(sessionId)}, ${JSON.stringify(callId)}, ${JSON.stringify(JSON.stringify(result))})`,
      );
    },
    cancelSession(sessionId, reason) {
      return evalJson(
        `globalThis.__FGAA_HEADLESS_PI__.cancelSession(${JSON.stringify(sessionId)}, ${JSON.stringify(reason)})`,
      ) as StepResponse;
    },
    getSessionState(sessionId) {
      return evalJson(
        `globalThis.__FGAA_HEADLESS_PI__.getSessionState(${JSON.stringify(sessionId)})`,
      ) as Record<string, unknown>;
    },
  };
}

test('Android headless Pi bundle: compact size, zero UI leakage, bare VM load & ping', () => {
  assert.equal(existsSync(bundlePath), true, `Bundle must exist at ${bundlePath}`);
  assert.deepEqual(
    readdirSync(dirname(bundlePath)),
    ['fgaa-pi-headless.js'],
    'assets/pi-headless/ must contain only fgaa-pi-headless.js without copied public/ assets',
  );
  const rawBytes = statSync(bundlePath).size;
  const content = readFileSync(bundlePath, 'utf8');
  const gzipBytes = gzipSync(Buffer.from(content, 'utf8'), { level: 9 }).length;

  assert.ok(rawBytes > 20_000, `Expected real Pi bundle (>20 KB), got ${rawBytes} bytes`);
  assert.ok(rawBytes < 500 * 1024, `Expected bundle < 500 KiB minified, got ${rawBytes} bytes`);
  assert.ok(gzipBytes < 150 * 1024, `Expected bundle < 150 KiB gzipped, got ${gzipBytes} bytes`);
  assert.equal(/\breact-dom\b/.test(content), false, 'Must not bundle react-dom');
  assert.equal(/\blucide-react\b/.test(content), false, 'Must not bundle lucide-react');

  const sandbox = createBareHeadlessSandbox();
  const ping = sandbox.ping();

  assert.equal(ping.ok, true);
  assert.equal(ping.piCoreVersion, '1.10.0');
  assert.equal(ping.bundleVersion, '1');
  assert.ok(typeof ping.skillCount === 'number' && ping.skillCount >= 10, `Unexpected skillCount: ${String(ping.skillCount)}`);
  assert.ok(typeof ping.toolCount === 'number' && ping.toolCount >= 5, `Unexpected toolCount: ${String(ping.toolCount)}`);
  assert.equal(ping.hasTextEncoder, true);
  assert.equal(ping.hasAbortController, true);

  // Verify polyfills inside the bare VM (CJK + 4-byte emoji UTF-8 roundtrip, AbortController, UUID, structuredClone)
  const polyfillCheck = JSON.parse(
    vm.runInContext(
      `(() => {
        const sample = "FGO 恢复🚀テスト";
        const encoded = new TextEncoder().encode(sample);
        const decoded = new TextDecoder().decode(encoded);
        const ac = new AbortController();
        let abortedFired = false;
        ac.signal.addEventListener("abort", () => { abortedFired = true; }, { once: true });
        ac.abort("stop");
        const cyclic = { a: 1 };
        cyclic.self = cyclic;
        const cloned = structuredClone(cyclic);
        return JSON.stringify({
          utf8Ok: decoded === sample,
          aborted: ac.signal.aborted,
          abortedFired,
          uuidLen: crypto.randomUUID().length,
          cyclicOk: cloned !== cyclic && cloned.self === cloned && cloned.a === 1,
          perfOk: typeof performance.now() === "number"
        });
      })()`,
      sandbox.ctx,
    ) as string,
  ) as Record<string, unknown>;

  assert.equal(polyfillCheck.utf8Ok, true);
  assert.equal(polyfillCheck.aborted, true);
  assert.equal(polyfillCheck.abortedFired, true);
  assert.equal(polyfillCheck.uuidLen, 36);
  assert.equal(polyfillCheck.cyclicOk, true);
  assert.equal(polyfillCheck.perfOk, true);
});

test('Android headless Pi bundle: full multi-turn Pi recovery loop (llm_chat -> capture_frame -> llm_chat -> click_target -> llm_chat -> completed)', async () => {
  const sandbox = createBareHeadlessSandbox();

  // Turn 1: Start recovery session -> Pi immediately suspends on llm_chat
  const step1 = await sandbox.startRecoverySession({
    runId: 'run_android_100',
    sessionId: 'sess_full_loop',
    incidentId: 'inc_net_popup_1',
    taskPhase: 'battle',
    connectionMode: 'VIRTUAL_CONFIRMED',
    displayId: 30,
    connectionGeneration: 7,
    gamePackage: 'com.bilibili.fatego',
    provider: { id: 'p_mock', model: 'mock-gpt-4o', label: 'Local Mock' },
    incidentSummary: '战斗第2面出现网络连接重试弹窗，本地规则重试失败',
    maxSteps: 6,
    maxClicks: 2,
  });

  assert.equal(step1.status, 'awaiting_host');
  assert.equal(step1.sessionId, 'sess_full_loop');
  assert.equal(step1.runId, 'run_android_100');
  assert.equal(step1.stepIndex, 1);
  assert.equal(step1.hostCall?.kind, 'llm_chat');

  const llmPayload1 = step1.hostCall!.payload as {
    requestId: string;
    model: string;
    messages: Array<{ role: string; content: string }>;
    tools?: Array<{ function: { name: string } }>;
  };
  assert.equal(llmPayload1.model, 'mock-gpt-4o');
  const advertisedTools = (llmPayload1.tools ?? []).map((t) => t.function.name);
  assert.ok(advertisedTools.includes('game__capture'), 'Must expose encoded game__capture tool');
  assert.ok(advertisedTools.includes('game__click'), 'Must expose encoded game__click tool');
  assert.ok(advertisedTools.includes('skills__find'), 'Must expose Pi skills__find tool');

  // Resume LLM #1 -> model decides to call game__capture
  const step2 = await sandbox.resumeHostCall('sess_full_loop', step1.hostCall!.callId, {
    ok: true,
    data: {
      requestId: llmPayload1.requestId,
      providerId: 'p_mock',
      model: 'mock-gpt-4o',
      content: '',
      toolCalls: [
        {
          id: 'tc_cap_1',
          name: 'game__capture',
          arguments: JSON.stringify({ purpose: 'inspect_network_popup' }),
        },
      ],
      finishReason: 'tool_calls',
      usage: { promptTokens: 120, completionTokens: 25, totalTokens: 145, known: true },
      durationMs: 42,
      statusCode: 200,
    },
  });

  assert.equal(step2.status, 'awaiting_host');
  assert.equal(step2.stepIndex, 2);
  assert.equal(step2.hostCall?.kind, 'capture_frame');
  assert.equal(step2.hostCall?.payload.displayId, 30);

  // Resume capture_frame with BOTH safe retry button AND forbidden spend/repeat buttons
  const step3 = await sandbox.resumeHostCall('sess_full_loop', step2.hostCall!.callId, {
    ok: true,
    data: {
      connectionGeneration: 7,
      displayId: 30,
      orientation: 'landscape',
      gamePackage: 'com.bilibili.fatego',
      screenLocked: false,
      frameFresh: true,
      gameWindowOnlyConfirmed: true,
      currentPage: 'network_error_popup',
      frameSignature: 'sig_popup_v1',
      targets: [
        { targetId: 'btn_retry', semantic: 'network_retry', label: '重试', unique: true, visible: true },
        { targetId: 'btn_refill', semantic: 'refill_ap', label: '圣晶石回复', unique: true, visible: true },
        { targetId: 'btn_repeat', semantic: 'repeat_quest', label: '再次挑战', unique: true, visible: true },
      ],
    },
  });

  assert.equal(step3.status, 'awaiting_host');
  assert.equal(step3.stepIndex, 3);
  assert.equal(step3.hostCall?.kind, 'llm_chat');

  // Verify SmartRecoveryController stripped forbidden targets before feeding tool result back to LLM
  const llmPayload2 = step3.hostCall!.payload as {
    requestId: string;
    messages: Array<{ role: string; name?: string; content: string }>;
  };
  const capToolMsg = llmPayload2.messages.find((m) => m.role === 'tool' && m.name === 'game__capture');
  assert.ok(capToolMsg, 'Tool result message for game__capture must be passed back to Pi LLM');
  const parsedCapResult = JSON.parse(capToolMsg!.content) as {
    status: string;
    data: { frameId: string; targets: Array<{ targetId: string }> };
  };
  assert.equal(parsedCapResult.status, 'ok');
  assert.deepEqual(
    parsedCapResult.data.targets.map((t) => t.targetId),
    ['btn_retry'],
    'SmartRecoveryController must filter out refill_ap and repeat_quest targets',
  );

  // Resume LLM #2 -> model calls game__click on btn_retry
  const step4 = await sandbox.resumeHostCall('sess_full_loop', step3.hostCall!.callId, {
    ok: true,
    data: {
      requestId: llmPayload2.requestId,
      providerId: 'p_mock',
      model: 'mock-gpt-4o',
      content: '',
      toolCalls: [
        {
          id: 'tc_clk_1',
          name: 'game__click',
          arguments: JSON.stringify({
            frameId: parsedCapResult.data.frameId,
            targetId: 'btn_retry',
            operationId: 'op_retry_1',
            purpose: 'dismiss_network_popup',
          }),
        },
      ],
      finishReason: 'tool_calls',
      usage: { promptTokens: 210, completionTokens: 30, totalTokens: 240, known: true },
      durationMs: 38,
      statusCode: 200,
    },
  });

  assert.equal(step4.status, 'awaiting_host');
  assert.equal(step4.stepIndex, 4);
  assert.equal(step4.hostCall?.kind, 'click_target');
  assert.equal(step4.hostCall?.payload.targetId, 'btn_retry');
  assert.equal(step4.hostCall?.payload.semantic, 'network_retry');
  assert.equal(step4.hostCall?.payload.displayId, 30);
  assert.equal(step4.hostCall?.payload.operationId, 'op_retry_1');

  // Resume click_target -> confirmed transition back to battle_wave2
  const step5 = await sandbox.resumeHostCall('sess_full_loop', step4.hostCall!.callId, {
    ok: true,
    data: {
      status: 'confirmed',
      observedPageAfter: 'battle_wave2',
    },
  });

  assert.equal(step5.status, 'awaiting_host');
  assert.equal(step5.stepIndex, 5);
  assert.equal(step5.hostCall?.kind, 'llm_chat');

  // Resume LLM #3 -> final assistant summary -> completed!
  const finalStep = await sandbox.resumeHostCall('sess_full_loop', step5.hostCall!.callId, {
    ok: true,
    data: {
      requestId: String(step5.hostCall!.payload.requestId),
      providerId: 'p_mock',
      model: 'mock-gpt-4o',
      content: '已点击网络重试按钮，游戏画面已回到 battle_wave2，交还原任务继续执行。',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 260, completionTokens: 28, totalTokens: 288, known: true },
      durationMs: 29,
      statusCode: 200,
    },
  });

  assert.equal(finalStep.status, 'completed');
  assert.equal(finalStep.sessionId, 'sess_full_loop');
  assert.equal(finalStep.runId, 'run_android_100');
  assert.equal(finalStep.incidentId, 'inc_net_popup_1');
  assert.equal(finalStep.outcome, 'recovered_ai');
  assert.equal(finalStep.actionsExecuted, 1);
  assert.equal(finalStep.toolCallsCount, 2);
  assert.equal(finalStep.modelCallsCount, 3);
  assert.ok(finalStep.assistantSummary?.includes('battle_wave2'));
  assert.ok(Array.isArray(finalStep.events) && finalStep.events.length >= 6);

  const state = sandbox.getSessionState('sess_full_loop');
  assert.equal(state.found, true);
  assert.equal(state.status, 'completed');
  assert.equal(state.runId, 'run_android_100');
  assert.equal(state.actionsExecuted, 1);
});

test('Android headless Pi bundle: cancelSession aborts immediately and blocks any subsequent click_target or llm_chat', async () => {
  const sandbox = createBareHeadlessSandbox();

  const step1 = await sandbox.startRecoverySession({
    runId: 'run_cancel_1',
    sessionId: 'sess_cancel_1',
    incidentId: 'inc_cancel_1',
    taskPhase: 'battle',
    connectionMode: 'SHIZUKU_LOCAL',
    displayId: 0,
    provider: { id: 'p_mock', model: 'mock-gpt-4o' },
    incidentSummary: '网络超时弹窗',
  });
  assert.equal(step1.status, 'awaiting_host');
  assert.equal(step1.hostCall?.kind, 'llm_chat');

  // Cancel mid-flight while waiting on llm_chat
  const cancelled = sandbox.cancelSession('sess_cancel_1', 'notification_stop_button');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.outcome, 'cancelled');
  assert.equal(cancelled.errorCode, 'AI_CANCELLED');
  assert.equal(cancelled.errorMessage, 'notification_stop_button');
  assert.equal(cancelled.actionsExecuted, 0);

  // Even if host tries to deliver a late LLM response containing game__click, ZERO clicks or llm calls may occur!
  const lateResume = await sandbox.resumeHostCall('sess_cancel_1', step1.hostCall!.callId, {
    ok: true,
    data: {
      content: '',
      toolCalls: [
        {
          id: 'tc_late_click',
          name: 'game__click',
          arguments: JSON.stringify({ targetId: 'btn_retry', operationId: 'op_late' }),
        },
      ],
      finishReason: 'tool_calls',
    },
  });
  assert.equal(lateResume.status, 'cancelled');
  assert.equal(lateResume.actionsExecuted, 0);
  assert.equal(lateResume.hostCall, undefined);

  const state = sandbox.getSessionState('sess_cancel_1');
  assert.equal(state.status, 'cancelled');
  assert.equal(state.pendingCallId, null);
});

test('Android headless Pi bundle: rejects forbidden semantic click, unauthorized click tool, over-budget clicks, and display drift', async () => {
  const sandbox = createBareHeadlessSandbox();

  // --- Case A: Forbidden semantic (refill_ap) & over-budget click (maxClicks=1) ---
  const s1 = await sandbox.startRecoverySession({
    runId: 'run_guard_1',
    sessionId: 'sess_guard_1',
    incidentId: 'inc_guard_1',
    taskPhase: 'battle',
    connectionMode: 'VIRTUAL_CONFIRMED',
    displayId: 30,
    connectionGeneration: 9,
    gamePackage: 'com.bilibili.fatego',
    provider: { id: 'p_mock', model: 'mock-gpt-4o' },
    incidentSummary: 'AP 弹窗与重试弹窗测试',
    maxClicks: 1,
    maxSteps: 6,
  });
  assert.equal(s1.hostCall?.kind, 'llm_chat');

  // Model captures frame
  const s2 = await sandbox.resumeHostCall('sess_guard_1', s1.hostCall!.callId, {
    ok: true,
    data: {
      toolCalls: [{ id: 'tc1', name: 'game__capture', arguments: '{"purpose":"check"}' }],
    },
  });
  assert.equal(s2.hostCall?.kind, 'capture_frame');

  const s3 = await sandbox.resumeHostCall('sess_guard_1', s2.hostCall!.callId, {
    ok: true,
    data: {
      connectionGeneration: 9,
      displayId: 30,
      orientation: 'landscape',
      gamePackage: 'com.bilibili.fatego',
      screenLocked: false,
      frameFresh: true,
      gameWindowOnlyConfirmed: true,
      currentPage: 'ap_and_retry_popup',
      frameSignature: 'sig_guard_v1',
      targets: [
        { targetId: 'btn_retry', semantic: 'network_retry', label: '重试', unique: true, visible: true },
        { targetId: 'btn_refill', semantic: 'refill_ap', label: '吃石', unique: true, visible: true },
      ],
    },
  });
  assert.equal(s3.hostCall?.kind, 'llm_chat');

  // 1) Model maliciously tries to click btn_refill (refill_ap) -> MUST NOT yield click_target!
  const s4 = await sandbox.resumeHostCall('sess_guard_1', s3.hostCall!.callId, {
    ok: true,
    data: {
      toolCalls: [
        {
          id: 'tc_evil',
          name: 'game__click',
          arguments: JSON.stringify({ targetId: 'btn_refill', operationId: 'op_evil_1', purpose: 'spend_sq' }),
        },
      ],
    },
  });
  assert.equal(
    s4.hostCall?.kind,
    'llm_chat',
    'Forbidden semantic refill_ap must be denied locally without ever emitting click_target',
  );
  const evilMsgs = s4.hostCall!.payload.messages as Array<{ role: string; content: string }>;
  const evilToolResult = evilMsgs[evilMsgs.length - 1];
  assert.ok(evilToolResult.content.includes('FORBIDDEN_SEMANTIC:refill_ap'));

  // 2) Model executes 1st allowed click (btn_retry) -> allowed (maxClicks=1)
  const s5 = await sandbox.resumeHostCall('sess_guard_1', s4.hostCall!.callId, {
    ok: true,
    data: {
      toolCalls: [
        {
          id: 'tc_ok_1',
          name: 'game__click',
          arguments: JSON.stringify({ targetId: 'btn_retry', operationId: 'op_ok_1', purpose: 'retry' }),
        },
      ],
    },
  });
  assert.equal(s5.hostCall?.kind, 'click_target');

  const s6 = await sandbox.resumeHostCall('sess_guard_1', s5.hostCall!.callId, {
    ok: true,
    data: { status: 'confirmed', observedPageAfter: 'popup_still_there' },
  });
  assert.equal(s6.hostCall?.kind, 'llm_chat');

  // 3) Model attempts 2nd click exceeding maxClicks=1 -> MUST NOT emit click_target!
  const s7 = await sandbox.resumeHostCall('sess_guard_1', s6.hostCall!.callId, {
    ok: true,
    data: {
      toolCalls: [
        {
          id: 'tc_over_budget',
          name: 'game__click',
          arguments: JSON.stringify({ targetId: 'btn_retry', operationId: 'op_ok_2', purpose: 'retry_again' }),
        },
      ],
    },
  });
  assert.equal(
    s7.hostCall?.kind,
    'llm_chat',
    'Second click beyond maxClicks=1 must be denied locally without emitting click_target',
  );
  const budgetMsgs = s7.hostCall!.payload.messages as Array<{ role: string; content: string }>;
  assert.ok(budgetMsgs[budgetMsgs.length - 1].content.includes('CLICK_BUDGET_EXHAUSTED'));

  const doneGuard = await sandbox.resumeHostCall('sess_guard_1', s7.hostCall!.callId, {
    ok: true,
    data: { content: '达到点击预算上限，已安全停机。', toolCalls: [] },
  });
  assert.equal(doneGuard.status, 'completed');
  assert.equal(doneGuard.actionsExecuted, 1);

  // --- Case B: Unauthorized click tool (grantedTools omits game.click) ---
  const u1 = await sandbox.startRecoverySession({
    runId: 'run_unauth_1',
    sessionId: 'sess_unauth_1',
    incidentId: 'inc_unauth_1',
    taskPhase: 'battle',
    connectionMode: 'SHIZUKU_LOCAL',
    displayId: 0,
    provider: { id: 'p_mock', model: 'mock-gpt-4o' },
    incidentSummary: '仅允许只读诊断，不允许点击',
    grantedTools: ['game.capture'],
  });
  assert.equal(u1.hostCall?.kind, 'llm_chat');
  const uTools = ((u1.hostCall!.payload.tools as Array<{ function: { name: string } }>) ?? []).map(
    (t) => t.function.name,
  );
  assert.ok(uTools.includes('game__capture'));
  assert.equal(uTools.includes('game__click'), false, 'game__click must not be advertised when not granted');

  // Model tries calling game__click anyway -> blocked by Pi / HostToolRegistry, ZERO click_target emitted
  const u2 = await sandbox.resumeHostCall('sess_unauth_1', u1.hostCall!.callId, {
    ok: true,
    data: {
      toolCalls: [
        {
          id: 'tc_unauth_click',
          name: 'game__click',
          arguments: JSON.stringify({ targetId: 'btn_retry', operationId: 'op_unauth' }),
        },
      ],
    },
  });
  assert.equal(u2.hostCall?.kind, 'llm_chat', 'Unauthorized game__click must never emit click_target');
  const uDone = await sandbox.resumeHostCall('sess_unauth_1', u2.hostCall!.callId, {
    ok: true,
    data: { content: '未授权点击权限，已停止操作。', toolCalls: [] },
  });
  assert.equal(uDone.status, 'completed');
  assert.equal(uDone.actionsExecuted, 0);

  // --- Case C: Display drift on capture_frame prevents issuing frameId & blocks subsequent click ---
  const d1 = await sandbox.startRecoverySession({
    runId: 'run_drift_1',
    sessionId: 'sess_drift_1',
    incidentId: 'inc_drift_1',
    taskPhase: 'battle',
    connectionMode: 'VIRTUAL_CONFIRMED',
    displayId: 30,
    connectionGeneration: 5,
    provider: { id: 'p_mock', model: 'mock-gpt-4o' },
    incidentSummary: '虚拟屏漂移测试',
  });
  const d2 = await sandbox.resumeHostCall('sess_drift_1', d1.hostCall!.callId, {
    ok: true,
    data: { toolCalls: [{ id: 'tc_dcap', name: 'game__capture', arguments: '{"purpose":"check_drift"}' }] },
  });
  assert.equal(d2.hostCall?.kind, 'capture_frame');
  const d3 = await sandbox.resumeHostCall('sess_drift_1', d2.hostCall!.callId, {
    ok: true,
    data: {
      connectionGeneration: 5,
      displayId: 0, // Drifted from 30 -> 0!
      orientation: 'landscape',
      gamePackage: 'com.bilibili.fatego',
      screenLocked: false,
      frameFresh: true,
      gameWindowOnlyConfirmed: true,
      currentPage: 'network_error_popup',
      frameSignature: 'sig_drift',
      targets: [{ targetId: 'btn_retry', semantic: 'network_retry', label: '重试', unique: true, visible: true }],
    },
  });
  assert.equal(d3.hostCall?.kind, 'llm_chat');
  const dMsgs = d3.hostCall!.payload.messages as Array<{ role: string; content: string }>;
  assert.ok(dMsgs[dMsgs.length - 1].content.includes('DISPLAY_OR_PACKAGE_DRIFT'));
  const dDone = await sandbox.resumeHostCall('sess_drift_1', d3.hostCall!.callId, {
    ok: true,
    data: { content: '检测到显示器漂移，禁止跨屏点击。', toolCalls: [] },
  });
  assert.equal(dDone.status, 'completed');
  assert.equal(dDone.actionsExecuted, 0);
});

test('Android headless Pi bundle: supports explicit recovery.recordEvent host call', async () => {
  const sandbox = createBareHeadlessSandbox();
  const r1 = await sandbox.startRecoverySession({
    runId: 'run_ev_1',
    sessionId: 'sess_ev_1',
    incidentId: 'inc_ev_1',
    taskPhase: 'settlement',
    connectionMode: 'SHIZUKU_LOCAL',
    displayId: 0,
    provider: { id: 'p_mock', model: 'mock-gpt-4o' },
    incidentSummary: '结算卡住仅记录诊断事件',
  });
  assert.equal(r1.hostCall?.kind, 'llm_chat');

  const r2 = await sandbox.resumeHostCall('sess_ev_1', r1.hostCall!.callId, {
    ok: true,
    data: {
      toolCalls: [
        {
          id: 'tc_ev_1',
          name: 'recovery__recordEvent',
          arguments: JSON.stringify({
            eventKind: 'diagnosis_note',
            summary: '结算页等待确认，暂不点击',
            detail: { safe: true },
          }),
        },
      ],
    },
  });
  assert.equal(r2.status, 'awaiting_host');
  assert.equal(r2.hostCall?.kind, 'record_event');
  assert.equal(r2.hostCall?.payload.eventKind, 'diagnosis_note');

  const r3 = await sandbox.resumeHostCall('sess_ev_1', r2.hostCall!.callId, {
    ok: true,
    data: { recorded: true },
  });
  assert.equal(r3.hostCall?.kind, 'llm_chat');

  const rDone = await sandbox.resumeHostCall('sess_ev_1', r3.hostCall!.callId, {
    ok: true,
    data: { content: '已记录诊断事件并安全结束。', toolCalls: [] },
  });
  assert.equal(rDone.status, 'completed');
  assert.equal(rDone.toolCallsCount, 1);
  assert.equal(rDone.actionsExecuted, 0);
});
