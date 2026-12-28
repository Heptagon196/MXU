import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeSupportedLanguage } from '../../src/i18n';
import { encodeQrMatrix, renderQrSvg } from '../../src/fgaa/agentConsole/qrSvg';
import { applyRuntimeEvent, parseRuntimeEvent, type RuntimeRun } from '../../src/fgaa/runtimeEvents';
import { useFgaaRuntimeStore } from '../../src/stores/fgaaRuntimeStore';
import { findForbiddenSyncKeys, isForbiddenSyncPath } from '../../src/fgaa/sync/syncAdapters';
import {
  agentConsoleBridge,
  DEFAULT_AGENT_CONSOLE_DISPLAY_URLS,
  DEFAULT_AGENT_CONSOLE_FALLBACK_INPUT_ENABLED,
  DEFAULT_AGENT_CONSOLE_SCOPE,
  DEFAULT_AGENT_CONSOLE_SCREENSHOT_ENABLED,
  formatAddedDate,
  formatDisplayAddress,
  getAgentConsoleBridgeAdapter,
  inferAuthorizationTtl,
  isLoopbackUrl,
  pickPreferredLanUrl,
  preferLanBaseUrl,
  resolveSessionConnectionUrls,
  SESSION_TTL_OPTIONS,
  setAgentConsoleBridgeAdapter,
  ttlToMcpHours,
  type AgentConsoleBridgeAdapter,
} from '../../src/fgaa/agentConsole/agentConsoleBridge';
import {
  DEFAULT_SESSION_CAPABILITIES,
  DEFAULT_SQ_REFILL_POLICY,
  type AgentConsoleSettings,
  type AgentConsoleStatusDto,
  type CreatedSessionDto,
  type DeviceHealthSnapshot,
  type Freshness,
  type SessionSummaryDto,
} from '../../src/fgaa/agentConsole/types';
import { handleAgentSimRequest } from '../../src/fgaa/agentConsole/laplaceAgentBridge';
import {
  executeRemoteRecoveryAction,
  fetchRemoteCampaignLedger,
  fetchRemoteRecentTraces,
  ProfileRegionMismatchError,
} from '../../src/fgaa/agentConsole/remotePiTools';
import { agentConsoleZhCNDict } from '../../src/fgaa/locales/zh-CN/agentConsole';
import { agentConsoleZhTWDict } from '../../src/fgaa/locales/zh-TW/agentConsole';
import { agentConsoleEnUSDict } from '../../src/fgaa/locales/en-US/agentConsole';
import { agentConsoleJaJPDict } from '../../src/fgaa/locales/ja-JP/agentConsole';
import { agentConsoleKoKRDict } from '../../src/fgaa/locales/ko-KR/agentConsole';

test('qrSvg generates valid ISO QR matrix & theme-safe SVG using currentColor with zero raw hex', () => {
  const url = 'http://192.168.1.23:12702/agent/s/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG/';
  const matrix = encodeQrMatrix(url);

  assert.ok(matrix.version >= 1 && matrix.version <= 10, `unexpected QR version: ${matrix.version}`);
  assert.equal(matrix.size, 17 + matrix.version * 4);
  assert.equal(matrix.modules.length, matrix.size);
  assert.ok(matrix.modules.every((row) => row.length === matrix.size));

  // Verify top-left 7x7 finder pattern corners & center core
  assert.equal(matrix.modules[0][0], true);
  assert.equal(matrix.modules[0][6], true);
  assert.equal(matrix.modules[6][0], true);
  assert.equal(matrix.modules[3][3], true);
  assert.equal(matrix.modules[1][1], false);
  assert.equal(matrix.modules[7][7], false); // separator

  const svg = renderQrSvg(url, { margin: 4, label: 'Agent Session QR' });
  const expectedView = matrix.size + 8;
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes(`viewBox="0 0 ${expectedView} ${expectedView}"`));
  assert.ok(svg.includes('fill="currentColor"'));
  assert.ok(svg.includes('fill="var(--color-bg-primary)"'));
  assert.ok(svg.includes('aria-label="Agent Session QR"'));
  assert.ok(!/#[0-9a-f]{3,8}/i.test(svg), 'QR SVG must not contain hardcoded hex colors');

  // Exceeding V10 byte capacity throws clean error
  assert.throws(() => encodeQrMatrix('a'.repeat(300)), /QR_PAYLOAD_TOO_LONG/);
});

test('parseRuntimeEvent & applyRuntimeEvent whitelist commandReceipt, patchState, and betweenRunsBoundary without sequence gaps', () => {
  const runId = '12345678-1234-4123-8123-123456789abc';
  const base = { protocol: 1, runId, nativeTaskId: 42, time: '2026-12-26T06:00:00Z' };

  const lines = [
    JSON.stringify({ ...base, sequence: 1, event: 'started', payload: { taskId: 'battle-1', mode: 'Battle' } }),
    JSON.stringify({
      ...base,
      sequence: 2,
      event: 'commandReceipt',
      payload: { commandId: 'cmd-1', runId, nativeTaskId: 42, controlEpoch: 3, status: 'acknowledged' },
    }),
    JSON.stringify({
      ...base,
      sequence: 3,
      event: 'patchState',
      payload: { patchId: 'patch-1', state: 'staged', runConfigRevision: 1 },
    }),
    JSON.stringify({
      ...base,
      sequence: 4,
      event: 'betweenRunsBoundary',
      payload: { boundarySeq: 1, completedRuns: 1, isRepeat: true, phase: 'NEXT_RUN_COMMITTED', appliedRevision: 2 },
    }),
    JSON.stringify({
      ...base,
      sequence: 5,
      event: 'patchState',
      payload: { patchId: 'patch-1', state: 'applied', runConfigRevision: 2 },
    }),
  ];

  let runs: RuntimeRun[] = [];
  for (const line of lines) {
    const parsed = parseRuntimeEvent(line);
    assert.ok(parsed, `expected valid runtime event for line: ${line}`);
    runs = applyRuntimeEvent(runs, parsed);
  }

  assert.equal(runs.length, 1);
  assert.equal(runs[0].sequence, 5);
  assert.equal(runs[0].incomplete, false, 'whitelisted P4-7 events must never trigger incomplete=true');
  assert.equal(runs[0].lastBoundarySeq, 1);
  assert.deepEqual(runs[0].lastPatchState, {
    patchId: 'patch-1',
    state: 'applied',
    runConfigRevision: 2,
  });
  assert.equal(runs[0].messages.length, 4);

  // Malformed new event payloads must be rejected
  assert.equal(
    parseRuntimeEvent(JSON.stringify({ ...base, sequence: 6, event: 'commandReceipt', payload: {} })),
    null,
  );
  assert.equal(
    parseRuntimeEvent(JSON.stringify({ ...base, sequence: 6, event: 'patchState', payload: { patchId: 123 } })),
    null,
  );
  assert.equal(
    parseRuntimeEvent(JSON.stringify({ ...base, sequence: 6, event: 'betweenRunsBoundary', payload: { boundarySeq: 'bad' } })),
    null,
  );

  // Store consume absorbs P4-7 events cleanly without leaking into ordinary text output
  const ordinary = useFgaaRuntimeStore.getState().consume('inst-p47', lines.join('\n'));
  assert.equal(ordinary, '');
  const stored = useFgaaRuntimeStore.getState().instances['inst-p47'];
  assert.equal(stored?.length, 1);
  assert.equal(stored?.[0].incomplete, false);
  assert.equal(stored?.[0].sequence, 5);
});

test('syncAdapters rejects all P4-7 device-local keys and paths (T25)', () => {
  const polluted = {
    version: 1,
    settings: {
      agentConsoleEnabled: true,
      agentConsolePort: 12702,
      agentConsoleScope: 'lan',
      agentConsoleSettings: { port: 12702 },
      trustedPeers: [{ deviceId: 'dev-1' }],
      agentDrafts: [{ draftId: 'draft-1' }],
      agentStaged: [{ patchId: 'patch-1' }],
      'agent-console': { sessions: [] },
      peerToken: 'secret-token',
      csrfToken: 'secret-csrf',
    },
  };

  const hits = findForbiddenSyncKeys(polluted);
  for (const expected of [
    'settings.agentConsoleEnabled',
    'settings.agentConsolePort',
    'settings.agentConsoleScope',
    'settings.agentConsoleSettings',
    'settings.trustedPeers',
    'settings.agentDrafts',
    'settings.agentStaged',
    'settings.agent-console',
    'settings.peerToken',
    'settings.csrfToken',
  ]) {
    assert.ok(hits.includes(expected), `expected forbidden sync key hit: ${expected}, got ${hits.join(', ')}`);
  }

  // Strictly local paths under data/fgaa/
  assert.equal(isForbiddenSyncPath('agent-console/settings.json'), true);
  assert.equal(isForbiddenSyncPath('agent-console/sessions.json'), true);
  assert.equal(isForbiddenSyncPath('agent-console/trusted-peers.json'), true);
  assert.equal(isForbiddenSyncPath('agent-console/audit.jsonl'), true);
  assert.equal(isForbiddenSyncPath('data/fgaa/agent-staged/patch-1.json'), true);
  assert.equal(isForbiddenSyncPath('data\\fgaa\\agent-drafts\\draft-1.json'), true);
  assert.equal(isForbiddenSyncPath('battle-library.json'), false);
  assert.equal(isForbiddenSyncPath('data/fgaa/global-settings.json'), false);
});

test('agentConsoleBridge supports mockable adapter round-trip and clean reset', async () => {
  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const calls: string[] = [];

  const mockStatus: AgentConsoleStatusDto = {
    enabled: true,
    running: true,
    scope: 'loopback',
    configuredPort: 12702,
    actualPort: 12702,
    bindInterfaceIp: null,
    urls: ['http://127.0.0.1:12702'],
    localInterfaces: [{ name: 'loopback', ip: '127.0.0.1', isLoopback: true, isPrivate: true }],
    deviceId: 'fgaa-dev-test',
    deviceName: 'Test PC',
    acceptingPairRequests: false,
    activeSessionCount: 1,
    trustedPeerCount: 0,
    remotePeerCount: 0,
    screenshotSettings: { enabled: false, redactTopBarPx: 36, redactNameBands: true, maxFrameAgeMs: 5000 },
    fallbackInputEnabled: false,
    arbiterSummary: {
      instanceId: 'default',
      activeRunId: null,
      controlState: { state: 'idle' },
      epochs: {
        controlEpoch: 1,
        sceneEpoch: 0,
        runConfigRevision: 0,
        libraryRevision: 0,
        connectionGeneration: 0,
        boundarySeq: 0,
      },
      activeWriterSession: null,
      activeStagedPatch: null,
      stopQueueAfterBattle: false,
    },
  };

  const mockCreated: CreatedSessionDto = {
    summary: {
      sessionId: 'sess-mock-1',
      label: 'Mock Monitor',
      role: 'observer',
      capabilities: {
        allowAppleToggle: false,
        allowPreVerifiedPlanSwitch: false,
        allowSanitizedScreenshot: false,
        allowFallbackInput: false,
      },
      ttl: 'until_app_exit',
      createdAt: '2026-12-26T06:00:00Z',
      expiresAt: null,
      revoked: false,
      revokedAt: null,
      lastSeenAt: null,
    },
    token: 'tok-mock-123',
    csrfToken: 'csrf-mock-123',
    sessionUrl: 'http://127.0.0.1:12702/agent/s/tok-mock-123/',
    manualUrl: 'http://127.0.0.1:12702/agent/s/tok-mock-123/manual',
    bearerApiBaseUrl: 'http://127.0.0.1:12702/agent/api/v1',
    recommendedPrompt: 'Monitor my FGAA run.',
  };

  const mockAdapter = {
    ...defaultAdapter,
    async getStatus(instanceId?: string) {
      calls.push(`getStatus:${instanceId ?? 'default'}`);
      return mockStatus;
    },
    async createSession(params) {
      calls.push(`createSession:${params.label}:${params.role ?? 'default'}`);
      return mockCreated;
    },
    async notifyAi6RecoveryState(params) {
      calls.push(`ai6:${params.instanceId}:${params.grantId}:${params.active}`);
    },
    async updateFallbackInputPolicy(enabled: boolean) {
      calls.push(`fallbackInput:${enabled}`);
      return enabled;
    },
    async updateAuthorization(params) {
      calls.push(
        `updateAuth:${params.kind}:${params.id}:${params.label ?? ''}:${params.ttl ?? ''}`,
      );
    },
  } satisfies AgentConsoleBridgeAdapter;

  setAgentConsoleBridgeAdapter(mockAdapter);
  try {
    const status = await agentConsoleBridge.getStatus('inst-1');
    assert.equal(status.actualPort, 12702);
    assert.equal(status.fallbackInputEnabled, false);
    const created = await agentConsoleBridge.createSession({ label: 'Mock Monitor', role: 'observer' });
    assert.equal(created.summary.sessionId, 'sess-mock-1');
    assert.equal(created.connectUrl, 'http://127.0.0.1:12702/agent/connect?token=tok-mock-123');
    assert.equal(created.shortBaseUrl, 'http://127.0.0.1:12702/agent');
    await agentConsoleBridge.notifyAi6RecoveryState({
      instanceId: 'inst-1',
      grantId: 'grant-1',
      active: true,
    });
    const enabled = await agentConsoleBridge.updateFallbackInputPolicy(true);
    assert.equal(enabled, true);
    const disabled = await agentConsoleBridge.updateFallbackInputPolicy(false);
    assert.equal(disabled, false);
    await agentConsoleBridge.updateAuthorization({
      kind: 'session',
      id: 'sess-mock-1',
      label: 'Renamed Bot',
      ttl: 'days7',
    });
    assert.deepEqual(calls, [
      'getStatus:inst-1',
      'createSession:Mock Monitor:observer',
      'ai6:inst-1:grant-1:true',
      'fallbackInput:true',
      'fallbackInput:false',
      'updateAuth:session:sess-mock-1:Renamed Bot:days7',
    ]);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }

  assert.strictEqual(getAgentConsoleBridgeAdapter(), defaultAdapter);
});

test('ProductShell agentConsole locale sync prefers i18n.language over lazy-load fallback resolvedLanguage and listens to languageChanged', async () => {
  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const syncedLocales: string[] = [];

  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    async setLocale(locale: string) {
      syncedLocales.push(locale);
    },
  });

  try {
    // Simulate startup race: i18n.language is already 'zh-CN', while i18n.resolvedLanguage is
    // still the synchronously bundled 'en-US' fallback before lazy-loading completes.
    const resolveSyncLocale = (
      nextLanguage: string | undefined,
      language: string | undefined,
      resolvedLanguage: string | undefined,
    ) =>
      normalizeSupportedLanguage(nextLanguage) ??
      normalizeSupportedLanguage(language) ??
      normalizeSupportedLanguage(resolvedLanguage);

    const startupLocale = resolveSyncLocale(undefined, 'zh-CN', 'en-US');
    assert.equal(startupLocale, 'zh-CN');
    await agentConsoleBridge.setLocale(startupLocale);

    // Unsupported language still falls back cleanly to resolvedLanguage.
    const fallbackLocale = resolveSyncLocale(undefined, 'fr-FR', 'en-US');
    assert.equal(fallbackLocale, 'en-US');
    await agentConsoleBridge.setLocale(fallbackLocale);

    // Runtime languageChanged event passes the new concrete language immediately.
    const switchedLocale = resolveSyncLocale('ja-JP', 'zh-CN', 'zh-CN');
    assert.equal(switchedLocale, 'ja-JP');
    await agentConsoleBridge.setLocale(switchedLocale);

    assert.deepEqual(syncedLocales, ['zh-CN', 'en-US', 'ja-JP']);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }

  // Guard ProductShell.tsx source against regressing to `i18n.resolvedLanguage || i18n.language`
  const productShellPath = fileURLToPath(
    new URL('../../src/fgaa/ProductShell.tsx', import.meta.url),
  );
  const productShellSrc = readFileSync(productShellPath, 'utf8');
  assert.match(
    productShellSrc,
    /import\s*\{[^}]*\bnormalizeSupportedLanguage\b[^}]*\}\s*from\s*['"]\.\.\/i18n['"]/,
    'ProductShell.tsx must import normalizeSupportedLanguage from ../i18n',
  );
  assert.equal(
    productShellSrc.includes('i18n.resolvedLanguage || i18n.language'),
    false,
    'ProductShell.tsx must not prefer i18n.resolvedLanguage over i18n.language',
  );
  const langIdx = productShellSrc.indexOf('normalizeSupportedLanguage(i18n.language)');
  const resolvedIdx = productShellSrc.indexOf('normalizeSupportedLanguage(i18n.resolvedLanguage)');
  assert.ok(langIdx !== -1 && resolvedIdx !== -1 && langIdx < resolvedIdx,
    'ProductShell.tsx must evaluate normalizeSupportedLanguage(i18n.language) before i18n.resolvedLanguage',
  );
  assert.match(
    productShellSrc,
    /i18n\.on\(\s*['"]languageChanged['"]\s*,\s*syncLocale\s*\)/,
    'ProductShell.tsx must subscribe to i18n languageChanged events',
  );
  assert.match(
    productShellSrc,
    /i18n\.off\(\s*['"]languageChanged['"]\s*,\s*syncLocale\s*\)/,
    'ProductShell.tsx must unsubscribe from i18n languageChanged events on cleanup',
  );
});

test('agentConsoleBridge TTL, expiry inference, added-date formatting, and partial updateAuthorization fallback', async () => {
  assert.deepEqual(SESSION_TTL_OPTIONS, ['until_app_exit', 'hours24', 'days7', 'persistent']);
  assert.equal(ttlToMcpHours('until_app_exit'), null);
  assert.equal(ttlToMcpHours('hours24'), 24);
  assert.equal(ttlToMcpHours('days7'), 168);
  assert.equal(ttlToMcpHours('persistent'), null);

  assert.equal(inferAuthorizationTtl('until_app_exit', '2026-12-26T00:00:00Z', null), 'until_app_exit');
  assert.equal(inferAuthorizationTtl('days7', '2026-12-26T00:00:00Z', null), 'days7');
  assert.equal(inferAuthorizationTtl(undefined, '2026-12-26T00:00:00Z', null), 'persistent');
  assert.equal(
    inferAuthorizationTtl(undefined, '2026-12-26T00:00:00Z', '2026-12-27T00:00:00Z'),
    'hours24',
  );
  assert.equal(
    inferAuthorizationTtl(undefined, '2026-12-26T00:00:00Z', '2027-01-02T00:00:00Z'),
    'days7',
  );

  const formatted = formatAddedDate('2026-12-26T12:00:00Z');
  assert.ok(formatted && /^\d{4}-\d{2}-\d{2}$/.test(formatted), `unexpected date: ${formatted}`);
  assert.equal(formatAddedDate('not-a-date'), null);
  assert.equal(formatAddedDate(null), null);

  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const partialAdapter: AgentConsoleBridgeAdapter = {
    ...defaultAdapter,
    updateAuthorization: undefined,
  };
  setAgentConsoleBridgeAdapter(partialAdapter);
  try {
    await assert.doesNotReject(() =>
      agentConsoleBridge.updateAuthorization({ kind: 'mcp', id: 'mcp-1', label: 'Cursor', ttl: 'persistent' }),
    );
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }
});

test('DEFAULT_SESSION_CAPABILITIES omits screenshot count/window budgets and defaults allowFallbackInput to false', () => {
  assert.equal(DEFAULT_SESSION_CAPABILITIES.allowFallbackInput, false);
  assert.equal('maxScreenshotCount' in DEFAULT_SESSION_CAPABILITIES, false);
  assert.equal('maxScreenshotWindowSecs' in DEFAULT_SESSION_CAPABILITIES, false);
});

test('agentConsoleBridge.updateFallbackInputPolicy gracefully handles partial browser mock adapters', async () => {
  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const partialAdapter: AgentConsoleBridgeAdapter = {
    ...defaultAdapter,
    updateFallbackInputPolicy: undefined,
  };
  setAgentConsoleBridgeAdapter(partialAdapter);
  try {
    assert.equal(await agentConsoleBridge.updateFallbackInputPolicy(true), true);
    assert.equal(await agentConsoleBridge.updateFallbackInputPolicy(false), false);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }
});

test('parseRuntimeEvent & applyRuntimeEvent whitelist P4-7d events (battleTraceSummary, modalBlocked, watchdogStall, deviceHealth, accountResources)', () => {
  const runId = '22345678-1234-4123-8123-123456789abc';
  const base = { protocol: 1, runId, nativeTaskId: 77, time: '2026-12-26T08:00:00Z' };

  const lines = [
    JSON.stringify({ ...base, sequence: 1, event: 'started', payload: { taskId: 'farm-lb0', mode: 'Battle' } }),
    JSON.stringify({
      ...base,
      sequence: 2,
      event: 'deviceHealth',
      payload: { batteryPercent: 85, isCharging: true, screenOn: true },
    }),
    JSON.stringify({
      ...base,
      sequence: 3,
      event: 'accountResources',
      payload: { currentAp: 120, maxAp: 145, sqBalance: 210 },
    }),
    JSON.stringify({
      ...base,
      sequence: 4,
      event: 'modalBlocked',
      payload: {
        modalType: 'unknown_dialog',
        title: '提示',
        body: '该支援角色不存在。',
        buttons: [{ index: 0, label: '退出' }],
        sceneEpoch: 2,
        stallSeconds: 12,
      },
    }),
    JSON.stringify({
      ...base,
      sequence: 5,
      event: 'watchdogStall',
      payload: { reason: 'support_fade_loop', stallSeconds: 45, idlePolls: 90, sceneEpoch: 3 },
    }),
    JSON.stringify({
      ...base,
      sequence: 6,
      event: 'battleTraceSummary',
      payload: {
        runId,
        runIndex: 1,
        turnsActual: 3,
        outcome: 'completed',
        skillsExecuted: ['a1', 'b2', 'c3'],
        anomalies: [],
        availableSnapshots: [],
      },
    }),
  ];

  let runs: RuntimeRun[] = [];
  for (const line of lines) {
    const parsed = parseRuntimeEvent(line);
    assert.ok(parsed, `expected valid P4-7d runtime event for line: ${line}`);
    runs = applyRuntimeEvent(runs, parsed);
  }

  assert.equal(runs.length, 1);
  assert.equal(runs[0].sequence, 6);
  assert.equal(runs[0].incomplete, false);
  assert.equal(runs[0].messages.length, 5);

  // Malformed P4-7d events are rejected
  assert.equal(
    parseRuntimeEvent(JSON.stringify({ ...base, sequence: 7, event: 'modalBlocked', payload: { buttons: 'not-array' } })),
    null,
  );
  assert.equal(
    parseRuntimeEvent(JSON.stringify({ ...base, sequence: 7, event: 'watchdogStall', payload: { stallSeconds: -5 } })),
    null,
  );
  assert.equal(
    parseRuntimeEvent(JSON.stringify({ ...base, sequence: 7, event: 'battleTraceSummary', payload: { runIndex: 'bad' } })),
    null,
  );
});

test('agentConsoleBridge.setActiveInstance forwards non-empty instanceId, no-ops cleanly in browser mode, and swallows errors', async () => {
  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const calls: string[] = [];

  // Default adapter in browser/Node mode (non-Tauri) must gracefully no-op
  await assert.doesNotReject(() => agentConsoleBridge.setActiveInstance('inst_browser_1'));

  // Mock adapter receives trimmed non-empty instanceId and ignores empty/whitespace values
  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    async setActiveInstance(instanceId: string) {
      calls.push(instanceId);
    },
  });
  try {
    await agentConsoleBridge.setActiveInstance('  inst_live_42  ');
    await agentConsoleBridge.setActiveInstance('   ');
    await agentConsoleBridge.setActiveInstance('');
    assert.deepEqual(calls, ['inst_live_42']);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }

  // Partial mock adapter without setActiveInstance no-ops cleanly
  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    setActiveInstance: undefined,
  });
  try {
    await assert.doesNotReject(() => agentConsoleBridge.setActiveInstance('inst_partial_1'));
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }

  // Errors from adapter.setActiveInstance are swallowed silently
  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    async setActiveInstance() {
      throw new Error('host not ready');
    },
  });
  try {
    await assert.doesNotReject(() => agentConsoleBridge.setActiveInstance('inst_err_1'));
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }
});

test('SqRefillPolicy is simplified to a single allowSqRefill toggle with zero legacy cap/floor fields (T37)', async () => {
  assert.deepEqual(DEFAULT_SQ_REFILL_POLICY, { allowSqRefill: false });
  assert.deepEqual(Object.keys(DEFAULT_SQ_REFILL_POLICY), ['allowSqRefill']);

  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const sent: Array<Record<string, unknown>> = [];
  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    async updateSqPolicy(policy) {
      sent.push({ ...policy });
      return { allowSqRefill: policy.allowSqRefill };
    },
  });
  try {
    const enabled = await agentConsoleBridge.updateSqPolicy({ allowSqRefill: true });
    assert.deepEqual(enabled, { allowSqRefill: true });
    const disabled = await agentConsoleBridge.updateSqPolicy({ allowSqRefill: false });
    assert.deepEqual(disabled, { allowSqRefill: false });
    assert.deepEqual(sent, [{ allowSqRefill: true }, { allowSqRefill: false }]);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }
});

test('laplaceAgentBridge handleAgentSimRequest handles success, validation error, and bounded timeout', async () => {
  const replies: Array<Record<string, unknown>> = [];

  const okReply = await handleAgentSimRequest(
    {
      requestId: 'sim-1',
      payload: {
        bundle: { inputFingerprint: 'fp-1' },
        irPlan: { steps: [] },
        scenarios: [{ id: 's1' }],
        timeoutMs: 5000,
      },
    },
    {
      runBatch: async () => ({
        passCount: 1,
        totalCount: 1,
        failClusters: [],
        minimalSeeds: [],
      }),
      reply: async (p) => {
        replies.push(p as unknown as Record<string, unknown>);
        return true;
      },
    },
  );
  assert.equal(okReply.ok, true);
  assert.equal(okReply.requestId, 'sim-1');
  assert.equal((okReply.result as { passCount: number }).passCount, 1);

  const nestedOpReply = await handleAgentSimRequest(
    {
      requestId: 'sim-nested-op',
      payload: {
        op: 'runBatch',
        opPayload: {
          bundle: { inputFingerprint: 'fp-op-1' },
          irPlan: { steps: ['a1'] },
          scenarios: [{ id: 's-op-1' }],
        },
        timeoutMs: 5000,
      },
    },
    {
      runBatch: async (p) => {
        assert.equal((p.bundle as unknown as { inputFingerprint: string }).inputFingerprint, 'fp-op-1');
        assert.deepEqual(p.irPlan, { steps: ['a1'] });
        assert.equal(p.scenarios.length, 1);
        return {
          passCount: 1,
          totalCount: 1,
          failClusters: [],
          minimalSeeds: [],
        };
      },
      reply: async (p) => {
        replies.push(p as unknown as Record<string, unknown>);
        return true;
      },
    },
  );
  assert.equal(nestedOpReply.ok, true);
  assert.equal(nestedOpReply.requestId, 'sim-nested-op');

  const badReply = await handleAgentSimRequest(
    { requestId: 'sim-bad', bundle: null },
    {
      reply: async (p) => {
        replies.push(p as unknown as Record<string, unknown>);
      },
    },
  );
  assert.equal(badReply.ok, false);
  assert.match(badReply.error ?? '', /INVALID_SIM_REQUEST/);

  const timeoutReply = await handleAgentSimRequest(
    {
      requestId: 'sim-timeout',
      bundle: {},
      irPlan: {},
      scenarios: [],
      timeoutMs: 1000,
    },
    {
      runBatch: (_payload, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      reply: async (p) => {
        replies.push(p as unknown as Record<string, unknown>);
      },
    },
  );
  assert.equal(timeoutReply.ok, false);
  assert.match(timeoutReply.error ?? '', /SIMULATOR_TIMEOUT/);
  assert.equal(replies.length, 4);
});

test('remotePiTools P4-7d trace/ledger fetchers and T29-guarded recovery action work cleanly', async () => {
  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const recoveryCalls: Array<Record<string, unknown>> = [];

  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    remoteProxyTraces: async () => ({
      status: 200,
      endpointIp: '192.168.1.88',
      endpointPort: 12702,
      rediscoveredViaIpDrift: false,
      body: {
        traces: [
          {
            runId: 'run-1',
            runIndex: 1,
            turnsActual: 3,
            outcome: 'completed',
            skillsExecuted: ['a1'],
            anomalies: [],
            availableSnapshots: [],
            recordedAt: '2026-12-26T08:00:00Z',
          },
        ],
      },
    }),
    remoteProxyLedger: async () => ({
      status: 200,
      endpointIp: '192.168.1.88',
      endpointPort: 12702,
      rediscoveredViaIpDrift: false,
      body: {
        ledger: {
          campaignId: 'camp-01',
          startedAt: '2026-12-26T00:00:00Z',
          updatedAt: '2026-12-26T08:00:00Z',
          totalRuns: 15,
          runsByQuest: { lb0: 15 },
          applesConsumed: { Gold: 3 },
          sqConsumed: 0,
          bondDeltas: {},
          materialDrops: {},
          interventions: [],
        },
      },
    }),
    remoteProxyRecovery: async (params) => {
      recoveryCalls.push(params as unknown as Record<string, unknown>);
      return {
        status: 202,
        endpointIp: '192.168.1.88',
        endpointPort: 12702,
        rediscoveredViaIpDrift: false,
        body: { ok: true, commandId: 'cmd-rec-1' },
      };
    },
  });

  try {
    const traces = await fetchRemoteRecentTraces('android-1');
    assert.equal(traces.length, 1);
    assert.equal(traces[0].runId, 'run-1');

    const ledger = await fetchRemoteCampaignLedger('android-1');
    assert.equal(ledger?.campaignId, 'camp-01');
    assert.equal(ledger?.totalRuns, 15);

    // T29 mismatch blocks recovery write
    await assert.rejects(
      () =>
        executeRemoteRecoveryAction({
          deviceId: 'android-1',
          action: 'dismiss_modal',
          expectedSceneEpoch: 2,
          buttonIndex: 0,
          localProfile: { profileId: 'cn-main', region: 'CN' },
          remoteSnapshot: { profileId: 'jp-alt', region: 'JP' },
        }),
      ProfileRegionMismatchError,
    );
    assert.equal(recoveryCalls.length, 0);

    // Matching profile dispatches recovery
    const res = await executeRemoteRecoveryAction({
      deviceId: 'android-1',
      action: 'dismiss_modal',
      expectedSceneEpoch: 2,
      buttonIndex: 0,
      localProfile: { profileId: 'cn-main', region: 'CN' },
      remoteSnapshot: { profileId: 'cn-main', region: 'CN' },
    });
    assert.equal(res.status, 202);
    assert.equal(recoveryCalls.length, 1);
    assert.equal(recoveryCalls[0].action, 'dismiss_modal');
    assert.equal(recoveryCalls[0].expectedSceneEpoch, 2);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }
});

test('Safety and network defaults keep LAN scope, screenshot & emergency touch ON while Saint Quartz refill stays OFF', () => {
  assert.equal(DEFAULT_AGENT_CONSOLE_SCOPE, 'lan');
  assert.deepEqual(DEFAULT_AGENT_CONSOLE_DISPLAY_URLS, [
    'http://192.168.1.20:12702',
    'http://127.0.0.1:12702',
  ]);
  assert.equal(DEFAULT_AGENT_CONSOLE_SCREENSHOT_ENABLED, true);
  assert.equal(DEFAULT_AGENT_CONSOLE_FALLBACK_INPUT_ENABLED, true);
  assert.equal(DEFAULT_SQ_REFILL_POLICY.allowSqRefill, false);
  assert.deepEqual(Object.keys(DEFAULT_SQ_REFILL_POLICY), ['allowSqRefill']);
});

test('LAN URL helpers prefer reachable non-loopback address when scope is lan and preserve loopback otherwise', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:12702/agent/mcp'), true);
  assert.equal(isLoopbackUrl('http://localhost:12702/'), true);
  assert.equal(isLoopbackUrl('http://192.168.1.20:12702/agent/mcp'), false);

  const lanPreferred = pickPreferredLanUrl({
    scope: 'lan',
    urls: ['http://192.168.1.20:12702/', 'http://127.0.0.1:12702/'],
    actualPort: 12702,
    configuredPort: 12702,
    localInterfaces: [],
  });
  assert.equal(lanPreferred, 'http://192.168.1.20:12702');
  assert.equal(formatDisplayAddress(lanPreferred), '192.168.1.20:12702');

  const ifaceFallback = pickPreferredLanUrl({
    scope: 'lan',
    urls: ['http://127.0.0.1:12702'],
    actualPort: 12702,
    configuredPort: 12702,
    localInterfaces: [
      { name: 'Loopback', ip: '127.0.0.1', isLoopback: true, isPrivate: false },
      { name: 'Wi-Fi', ip: '192.168.1.55', isLoopback: false, isPrivate: true },
    ],
  });
  assert.equal(ifaceFallback, 'http://192.168.1.55:12702');

  assert.equal(
    pickPreferredLanUrl({
      scope: 'loopback',
      urls: ['http://192.168.1.20:12702', 'http://127.0.0.1:12702'],
      actualPort: 12702,
      configuredPort: 12702,
      localInterfaces: [{ name: 'Wi-Fi', ip: '192.168.1.20', isLoopback: false, isPrivate: true }],
    }),
    null,
  );

  assert.equal(
    preferLanBaseUrl('http://127.0.0.1:12702/agent/mcp', 'http://192.168.1.20:12702'),
    'http://192.168.1.20:12702/agent/mcp',
  );
  assert.equal(
    preferLanBaseUrl('http://127.0.0.1:12702/agent/s/tok_1/manual', 'http://192.168.1.20:12702'),
    'http://192.168.1.20:12702/agent/s/tok_1/manual',
  );
  assert.equal(
    preferLanBaseUrl('http://192.168.1.88:12702/agent/mcp', 'http://192.168.1.20:12702'),
    'http://192.168.1.88:12702/agent/mcp',
  );
  assert.equal(
    preferLanBaseUrl('http://127.0.0.1:12702/agent/mcp', null),
    'http://127.0.0.1:12702/agent/mcp',
  );
});

test('resolveSessionConnectionUrls prefers connectUrl + shortBaseUrl, upgrades loopback to LAN, and supports boundClientIp summary fields', () => {
  const summary: SessionSummaryDto = {
    sessionId: 'sess-bound-1',
    label: 'Claude',
    role: 'operator',
    capabilities: DEFAULT_SESSION_CAPABILITIES,
    ttl: 'days7',
    createdAt: '2026-12-27T00:00:00Z',
    expiresAt: '2027-01-03T00:00:00Z',
    revoked: false,
    revokedAt: null,
    lastSeenAt: '2026-12-27T01:00:00Z',
    boundClientIp: '192.168.1.50',
    boundNetworkLabel: 'Wi-Fi (192.168.1.0/24)',
  };
  assert.equal(summary.boundClientIp, '192.168.1.50');
  assert.equal(summary.boundNetworkLabel, 'Wi-Fi (192.168.1.0/24)');

  // Explicit loopback connectUrl + shortBaseUrl upgraded cleanly to LAN address
  const upgraded = resolveSessionConnectionUrls(
    {
      token: 'tok_short_1',
      sessionUrl: 'http://127.0.0.1:12702/agent/s/tok_short_1/',
      manualUrl: 'http://127.0.0.1:12702/agent/s/tok_short_1/manual',
      bearerApiBaseUrl: 'http://127.0.0.1:12702/agent/api/v1',
      connectUrl: 'http://127.0.0.1:12702/agent/connect?token=tok_short_1',
      shortBaseUrl: 'http://127.0.0.1:12702/agent/',
    },
    'http://192.168.1.20:12702',
  );
  assert.deepEqual(upgraded, {
    connectUrl: 'http://192.168.1.20:12702/agent/connect?token=tok_short_1',
    shortBaseUrl: 'http://192.168.1.20:12702/agent',
    shortStatusUrl: 'http://192.168.1.20:12702/agent/api/v1/status',
    shortManualUrl: 'http://192.168.1.20:12702/agent/manual',
  });

  // Legacy response omitting connectUrl & shortBaseUrl derives them cleanly
  const derived = resolveSessionConnectionUrls(
    {
      token: 'tok_legacy_2',
      sessionUrl: 'http://127.0.0.1:12702/agent/s/tok_legacy_2/',
      manualUrl: 'http://127.0.0.1:12702/agent/s/tok_legacy_2/manual',
      bearerApiBaseUrl: 'http://127.0.0.1:12702/agent/api/v1',
    },
    'http://192.168.1.20:12702',
  );
  assert.deepEqual(derived, {
    connectUrl: 'http://192.168.1.20:12702/agent/connect?token=tok_legacy_2',
    shortBaseUrl: 'http://192.168.1.20:12702/agent',
    shortStatusUrl: 'http://192.168.1.20:12702/agent/api/v1/status',
    shortManualUrl: 'http://192.168.1.20:12702/agent/manual',
  });

  // Loopback-only scope preserves 127.0.0.1
  const localOnly = resolveSessionConnectionUrls(
    {
      token: 'tok_local_3',
      sessionUrl: 'http://127.0.0.1:12702/agent/s/tok_local_3/',
      manualUrl: 'http://127.0.0.1:12702/agent/s/tok_local_3/manual',
      bearerApiBaseUrl: 'http://127.0.0.1:12702/agent/api/v1',
      connectUrl: 'http://127.0.0.1:12702/agent/connect?token=tok_local_3',
      shortBaseUrl: 'http://127.0.0.1:12702/agent',
    },
    null,
  );
  assert.equal(localOnly.connectUrl, 'http://127.0.0.1:12702/agent/connect?token=tok_local_3');
  assert.equal(localOnly.shortBaseUrl, 'http://127.0.0.1:12702/agent');
});

test('agentConsole locale bundles have 100% 5-locale key parity, radical simplification titles, and zero dev jargon', () => {
  const baseKeys = Object.keys(agentConsoleZhCNDict).sort();
  const allLocales = [
    ['zh-CN', agentConsoleZhCNDict, '远程控制'],
    ['zh-TW', agentConsoleZhTWDict, '遠端控制'],
    ['en-US', agentConsoleEnUSDict, 'Remote Control'],
    ['ja-JP', agentConsoleJaJPDict, 'リモート操作'],
    ['ko-KR', agentConsoleKoKRDict, '원격 제어'],
  ] as const;

  const requiredKeys = [
    'navLabel',
    'navSubtitle',
    'off.footerNote',
    'connection.toggleTitle',
    'connection.accessScope',
    'connection.scopeLan',
    'connection.scopeLocal',
    'connection.scopeSwitchedToast',
    'connection.statusWaitingLanAddress',
    'connection.statusControllingLanAddress',
    'common.save',
    'connection.permissionObserver',
    'connection.permissionOperator',
    'connection.ttlTitle',
    'ttl.until_app_exit',
    'ttl.hours24',
    'ttl.days7',
    'ttl.persistent',
    'connection.copyInfoBtn',
    'connection.copiedToast',
    'connection.copiedToastTtl.until_app_exit',
    'connection.copiedToastTtl.hours24',
    'connection.copiedToastTtl.days7',
    'connection.copiedToastTtl.persistent',
    'connection.moreMethodsLabel',
    'emergency.stopBtn',
    'emergency.stoppedToast',
    'more.showQr',
    'more.copyMcp',
    'more.mcpCopiedToastTtl.until_app_exit',
    'more.mcpCopiedToastTtl.hours24',
    'more.mcpCopiedToastTtl.days7',
    'more.mcpCopiedToastTtl.persistent',
    'more.pairDevice',
    'more.webhook',
    'more.webhookDesc',
    'more.webhookDescConfigured',
    'webhook.title',
    'webhook.subtitle',
    'webhook.urlLabel',
    'webhook.urlPlaceholder',
    'webhook.hint',
    'webhook.invalidUrl',
    'webhook.clearBtn',
    'webhook.savedToast',
    'webhook.clearedToast',
    'authorized.sectionTitle',
    'authorized.addedOn',
    'authorized.ttl.until_app_exit',
    'authorized.ttl.hours24',
    'authorized.ttl.days7',
    'authorized.ttl.persistent',
    'authorized.editBtnAria',
    'authorized.revokeBtn',
    'authorized.addConnection',
    'edit.title',
    'edit.nameLabel',
    'edit.nameRequired',
    'edit.nameTooLong',
    'edit.ttlLabel',
    'edit.savedToast',
    'safety.sectionTitle',
    'safety.screenshotTitle',
    'safety.touchTitle',
    'safety.touchConfirmTitle',
    'safety.sqTitle',
    'safety.sqOffDesc',
    'safety.sqOnDesc',
    'safety.sqConfirmMessage',
    'activity.title',
    'activity.viewMore',
    'remoteTarget.label',
    'rolesShort.observer',
    'rolesShort.operator',
  ];

  const removedEngineeringKeys = [
    'subpages.accessTitle',
    'subpages.safetyTitle',
    'subpages.activityTitle',
    'screenshot.redactTopBarTitle',
    'screenshot.maxFrameAgeTitle',
    'lanPeers.challengeIdLabel',
    'mcp.namespacesLabel',
    'audit.colStatus',
    'status.controlEpoch',
    'sessions.maxShotCount',
    'sessions.maxShotWindowSecs',
    'safety.sqMaxLabel',
    'safety.sqFloorLabel',
    'safety.sqNote',
  ];

  const devJargonPattern =
    /\b(?:AI-6|P0|P4-7|fail-closed|controlEpoch|sceneEpoch|403|409|412|JSON|CIDR|Challenge ID)\b/i;

  for (const [lang, dict, expectedTitle] of allLocales) {
    assert.deepEqual(
      Object.keys(dict).sort(),
      baseKeys,
      `agentConsole locale ${lang} keys diverged from zh-CN`,
    );
    assert.equal(dict.navLabel, expectedTitle, `unexpected navLabel for ${lang}`);
    for (const removedKey of removedEngineeringKeys) {
      assert.equal(
        removedKey in dict,
        false,
        `${lang} must not contain removed engineering key ${removedKey}`,
      );
    }
    for (const key of requiredKeys) {
      assert.ok(key in dict, `missing ${key} in ${lang}`);
    }
    const promptTemplate = dict['connection.promptTemplate'];
    for (const placeholder of ['{{role}}', '{{connectUrl}}', '{{shortBaseUrl}}', '{{statusUrl}}', '{{manualUrl}}']) {
      assert.ok(
        promptTemplate.includes(placeholder),
        `${lang}:connection.promptTemplate missing ${placeholder}`,
      );
    }
    for (const key of baseKeys) {
      const value = dict[key];
      assert.ok(value.trim().length > 0, `empty translation for ${lang}:${key}`);
      assert.equal(
        devJargonPattern.test(value),
        false,
        `internal dev jargon found in ${lang}:${key} -> "${value}"`,
      );
    }
    const screenshotDesc = dict['safety.screenshotDesc'];
    assert.equal(
      /(昵称|暱稱|player names|ニックネーム|닉네임)/i.test(screenshotDesc),
      false,
      `${lang}:safety.screenshotDesc must not claim nickname pixel redaction -> "${screenshotDesc}"`,
    );
  }
});

test('API-03/06/07 types and agentConsoleBridge.updateLocalWebhook round-trip cleanly', async () => {
  const estimatedFreshness: Freshness = 'estimated';
  assert.equal(estimatedFreshness, 'estimated');

  const health: DeviceHealthSnapshot = {
    batteryPercent: 80,
    isCharging: true,
    temperatureC: 36.5,
    screenOn: true,
    gameProcessAlive: true,
    transportKind: 'virtual_shizuku',
    screensaverActive: true,
  };
  assert.equal(health.screensaverActive, true);

  const partialSettings: Pick<AgentConsoleSettings, 'localWebhookUrl'> = {
    localWebhookUrl: 'http://127.0.0.1:8080/hook',
  };
  assert.equal(partialSettings.localWebhookUrl, 'http://127.0.0.1:8080/hook');

  const defaultAdapter = getAgentConsoleBridgeAdapter();
  const webhookCalls: Array<string | null> = [];
  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    async updateLocalWebhook(url: string | null) {
      webhookCalls.push(url);
      return url;
    },
  });
  try {
    assert.equal(
      await agentConsoleBridge.updateLocalWebhook('http://127.0.0.1:9000/events'),
      'http://127.0.0.1:9000/events',
    );
    assert.equal(await agentConsoleBridge.updateLocalWebhook(null), null);
    assert.deepEqual(webhookCalls, ['http://127.0.0.1:9000/events', null]);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }

  // Partial mock adapter without updateLocalWebhook gracefully trims/returns value
  setAgentConsoleBridgeAdapter({
    ...defaultAdapter,
    updateLocalWebhook: undefined,
  });
  try {
    assert.equal(
      await agentConsoleBridge.updateLocalWebhook('  http://127.0.0.1:8080/hook  '),
      'http://127.0.0.1:8080/hook',
    );
    assert.equal(await agentConsoleBridge.updateLocalWebhook('   '), null);
    assert.equal(await agentConsoleBridge.updateLocalWebhook(null), null);
  } finally {
    setAgentConsoleBridgeAdapter(null);
  }
});
