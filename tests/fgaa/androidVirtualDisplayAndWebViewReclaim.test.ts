import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  clearWebViewReclaimBlockTokensForTests,
  getActiveWebViewReclaimBlockReasons,
  hasActiveAiStreams,
  notifyReclaimGuardChange,
  registerActiveAiStreamProbe,
  setWebViewReclaimBlockToken,
  subscribeReclaimGuardChange,
} from '../../src/utils/memoryTrim.ts';
import {
  WebViewReclaimGuardReporter,
  evaluateWebViewReclaimGuard,
  hydrateWebViewReclaimStatus,
  shouldSkipAutoLaunchSideEffects,
  shouldSuppressStartupPrompts,
  useAndroidWebViewReclaimRestoreStore,
} from '../../src/fgaa/androidWebViewReclaimGuard.ts';
import { decodeWebViewReclaimStatus } from '../../src/fgaa/androidRuntimeDiagnostics.ts';
import {
  DEFAULT_VIRTUAL_DISPLAY_RESOLUTION,
  VIRTUAL_DISPLAY_RESOLUTION_PRESETS,
  parseVirtualDisplayResolution,
  resolveVirtualDisplayResolution,
} from '../../src/fgaa/androidConnection.ts';

const mxuRoot = fileURLToPath(new URL('../..', import.meta.url));
let server: ViteDevServer;
let modalMod: typeof import('../../src/components/connection/AndroidConnectionModal.tsx');
let runtimePanelMod: typeof import('../../src/fgaa/AndroidRuntimeStatusPanel.tsx');

before(async () => {
  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-vdisp-reclaim-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    plugins: [
      {
        name: 'ssr-inline-modal-portal',
        transform(code, id) {
          if (id.replace(/\\/g, '/').endsWith('/src/components/ui/Modal.tsx')) {
            return code.replace(
              /if\s*\(\s*typeof document === ['"]undefined['"]\s*\)\s*return null;/,
              "if (typeof document === 'undefined') return children;",
            );
          }
          return null;
        },
      },
    ],
    appType: 'custom',
  });
  modalMod = await server.ssrLoadModule('/src/components/connection/AndroidConnectionModal.tsx');
  runtimePanelMod = await server.ssrLoadModule('/src/fgaa/AndroidRuntimeStatusPanel.tsx');
});

after(async () => {
  await server?.close();
});

function flushMicrotasks(): Promise<void> {
  return new Promise((resolveDone) => setImmediate(resolveDone));
}

function baseModalProps(overrides: Record<string, unknown> = {}) {
  return {
    open: true,
    onClose: () => {},
    instanceId: 'default',
    running: false,
    connected: false,
    busy: false,
    activeStep: null,
    justSucceeded: false,
    source: 'virtual' as const,
    localBackend: 'shizuku' as const,
    onSelectSource: () => {},
    onSelectLocalBackend: () => {},
    capture: null,
    input: null,
    virtual: null,
    localShizuku: null,
    shizuku: {
      available: true,
      supported: true,
      granted: true,
      requesting: false,
      canRequest: false,
      uid: 2000,
      outcome: 'granted',
    },
    overlay: null,
    overlayFallbackRequired: false,
    rawError: '',
    highlightError: false,
    resolution: DEFAULT_VIRTUAL_DISPLAY_RESOLUTION,
    onChangeResolution: () => {},
    compatibleFocusOnly: false,
    onChangeCompatibleFocusOnly: () => {},
    foregroundAppGuardEnabled: true,
    onChangeForegroundAppGuardEnabled: () => {},
    onRefreshAll: () => {},
    onRequestShizuku: () => {},
    onGrantOverlay: () => {},
    onOpenOverlaySettings: () => {},
    onOpenAccessibilitySettings: () => {},
    onPrimaryAction: () => {},
    onDisconnect: () => {},
    ...overrides,
  };
}

test('Item 2b: Virtual display resolution defaults to 1280x720 (no 1600x720) and preserves saved choices', () => {
  assert.equal(DEFAULT_VIRTUAL_DISPLAY_RESOLUTION, '1280x720');
  assert.deepEqual([...VIRTUAL_DISPLAY_RESOLUTION_PRESETS], ['1280x720', '1920x1080', 'auto']);
  assert.equal(
    (VIRTUAL_DISPLAY_RESOLUTION_PRESETS as readonly string[]).includes('1600x720'),
    false,
  );

  // Unset/empty/invalid -> default 1280x720
  assert.equal(resolveVirtualDisplayResolution(null), '1280x720');
  assert.equal(resolveVirtualDisplayResolution(undefined), '1280x720');
  assert.equal(resolveVirtualDisplayResolution(''), '1280x720');
  assert.equal(resolveVirtualDisplayResolution('   '), '1280x720');
  assert.equal(resolveVirtualDisplayResolution('invalid'), '1280x720');
  assert.equal(resolveVirtualDisplayResolution('0x0'), '1280x720');

  // Existing explicitly saved choices are preserved
  assert.equal(resolveVirtualDisplayResolution('1280x720'), '1280x720');
  assert.equal(resolveVirtualDisplayResolution('1920x1080'), '1920x1080');
  assert.equal(resolveVirtualDisplayResolution('auto'), 'auto');
  assert.equal(resolveVirtualDisplayResolution('2400x1080'), '2400x1080');

  // Parsing dimensions for native virtual_create
  assert.deepEqual(parseVirtualDisplayResolution('1280x720'), { width: 1280, height: 720 });
  assert.deepEqual(parseVirtualDisplayResolution('1920x1080'), { width: 1920, height: 1080 });
  assert.deepEqual(parseVirtualDisplayResolution('auto'), { width: 0, height: 0 });
  assert.deepEqual(parseVirtualDisplayResolution(''), { width: 1280, height: 720 });
});

test('Item 2b + H-P1-2: AndroidConnectionModal nests virtual resolution inside collapsed Advanced Options (default 1280x720, no 1600x720, no duplicate resource pack)', () => {
  // Default collapsed state: Advanced Options collapsed, resolution hidden from main checklist
  const collapsedHtml = renderToStaticMarkup(
    createElement(modalMod.AndroidConnectionModal, baseModalProps({
      resources: [{ name: 'FGA', label: 'FGA' }],
      currentResourceName: 'FGA',
    })),
  );

  assert.match(collapsedHtml, /data-testid="modal-advanced-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(collapsedHtml, /data-testid="virtual-resolution-row"/);
  assert.doesNotMatch(collapsedHtml, /data-testid="virtual-resolution-select"/);
  assert.equal(
    collapsedHtml.includes('compatibleFocusLabel'),
    false,
    'compatible focus switch stays inside collapsed Advanced Options',
  );

  // Expanded Advanced Options: resolution selector with 1280x720 default, 1920x1080, auto, no 1600x720, no duplicate resource pack select
  const expandedHtml = renderToStaticMarkup(
    createElement(modalMod.AndroidConnectionModal, baseModalProps({
      defaultAdvancedOpen: true,
      resources: [{ name: 'FGA', label: 'FGA' }],
      currentResourceName: 'FGA',
    })),
  );
  assert.match(expandedHtml, /data-testid="modal-advanced-toggle"[^>]*aria-expanded="true"/);
  assert.match(expandedHtml, /data-testid="virtual-resolution-row"/);
  assert.match(expandedHtml, /data-testid="virtual-resolution-select"/);
  assert.match(expandedHtml, /<option value="1280x720" selected=""/);
  assert.match(expandedHtml, /<option value="1920x1080"/);
  assert.match(expandedHtml, /<option value="auto"/);
  assert.equal(expandedHtml.includes('1600x720'), false, 'must NOT include 1600x720 bloat preset');
  assert.equal(
    expandedHtml.includes('resourcePackLabel'),
    false,
    'must NOT render duplicate Resource Pack dropdown inside Advanced Options',
  );

  // Saved higher preset (1920x1080) is preserved
  const html1080 = renderToStaticMarkup(
    createElement(
      modalMod.AndroidConnectionModal,
      baseModalProps({ resolution: '1920x1080', defaultAdvancedOpen: true }),
    ),
  );
  assert.match(html1080, /<option value="1920x1080" selected=""/);

  // Saved custom resolution (2400x1080) is preserved without resetting
  const htmlCustom = renderToStaticMarkup(
    createElement(
      modalMod.AndroidConnectionModal,
      baseModalProps({ resolution: '2400x1080', defaultAdvancedOpen: true }),
    ),
  );
  assert.match(htmlCustom, /<option value="2400x1080" selected=""/);
});

test('Item 6: AndroidRuntimeStatusPanel renders WebView reclaim switch enabled by default (ON)', () => {
  const html = renderToStaticMarkup(
    createElement(runtimePanelMod.AndroidRuntimeStatusPanel, { mode: 'runtime' }),
  );
  assert.match(html, /name="webview_reclaim_enabled"/);
  assert.match(html, /name="webview_reclaim_enabled"[^>]*checked=""|checked=""[^>]*name="webview_reclaim_enabled"/);
});

test('UI compliance guardrail: modified Android UI files use only MXU semantic tokens (no hardcoded neutral colors or bg-accent text-white)', () => {
  const files = [
    'src/components/connection/AndroidConnectionModal.tsx',
    'src/fgaa/AndroidRuntimeStatusPanel.tsx',
  ];
  const forbiddenPatterns = [
    /\bbg-white\b/,
    /\bbg-gray-\d+/,
    /\bbg-slate-\d+/,
    /\btext-gray-\d+/,
    /\btext-slate-\d+/,
    /\bbg-accent\s+text-white\b/,
    /\btext-white\s+bg-accent\b/,
  ];
  for (const rel of files) {
    const src = readFileSync(resolve(mxuRoot, rel), 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(pattern.test(src), false, `${rel} must not contain ${pattern}`);
    }
  }
});

test('Item 6: evaluateWebViewReclaimGuard blocks on dirty editors / recoveryDraft / AI streaming and unblocks when clean', () => {
  assert.deepEqual(
    evaluateWebViewReclaimGuard({
      battleDirty: false,
      hasRecoveryDraft: false,
      assistantStreaming: false,
      editorBlockReasons: [],
    }),
    { blocked: false, reason: '' },
  );

  assert.deepEqual(
    evaluateWebViewReclaimGuard({
      battleDirty: true,
      hasRecoveryDraft: false,
      assistantStreaming: false,
    }),
    { blocked: true, reason: 'battle_editor_dirty' },
  );

  assert.deepEqual(
    evaluateWebViewReclaimGuard({
      battleDirty: false,
      hasRecoveryDraft: true,
      assistantStreaming: false,
    }),
    { blocked: true, reason: 'battle_recovery_draft' },
  );

  assert.deepEqual(
    evaluateWebViewReclaimGuard({
      battleDirty: false,
      hasRecoveryDraft: false,
      assistantStreaming: true,
    }),
    { blocked: true, reason: 'ai_streaming' },
  );

  assert.deepEqual(
    evaluateWebViewReclaimGuard({
      battleDirty: true,
      hasRecoveryDraft: false,
      assistantStreaming: true,
      editorBlockReasons: ['formation_editor_dirty', 'formation_editor_dirty', '  '],
    }),
    { blocked: true, reason: 'battle_editor_dirty,ai_streaming,formation_editor_dirty' },
  );
});

test('Item 6: memoryTrim reclaim block token registry & AI stream probe notifications work end-to-end', () => {
  clearWebViewReclaimBlockTokensForTests();
  let notifications = 0;
  const unsub = subscribeReclaimGuardChange(() => {
    notifications += 1;
  });

  try {
    assert.deepEqual(getActiveWebViewReclaimBlockReasons(), []);

    setWebViewReclaimBlockToken('formation-editor', true, 'formation_editor_dirty');
    assert.equal(notifications, 1);
    assert.deepEqual(getActiveWebViewReclaimBlockReasons(), ['formation_editor_dirty']);

    // Idempotent duplicate set does not spam listeners
    setWebViewReclaimBlockToken('formation-editor', true, 'formation_editor_dirty');
    assert.equal(notifications, 1);

    // Clearing releases immediately
    setWebViewReclaimBlockToken('formation-editor', false);
    assert.equal(notifications, 2);
    assert.deepEqual(getActiveWebViewReclaimBlockReasons(), []);

    // Active AI stream probe + edge notification
    let streaming = false;
    const unregProbe = registerActiveAiStreamProbe(() => streaming);
    assert.equal(hasActiveAiStreams(), false);
    streaming = true;
    notifyReclaimGuardChange();
    assert.equal(hasActiveAiStreams(), true);
    streaming = false;
    notifyReclaimGuardChange();
    assert.equal(hasActiveAiStreams(), false);
    unregProbe();
  } finally {
    unsub();
    clearWebViewReclaimBlockTokensForTests();
  }
});

test('Item 6: WebViewReclaimGuardReporter deduplicates transitions, coalesces in-flight updates, and retries after error', async () => {
  const sent: Array<{ blocked: boolean; reason: string }> = [];
  let resolveFirst!: () => void;
  let callCount = 0;

  const reporter = new WebViewReclaimGuardReporter({
    send: async (blocked, reason) => {
      callCount += 1;
      sent.push({ blocked, reason });
      if (callCount === 1) {
        await new Promise<void>((r) => {
          resolveFirst = r;
        });
      }
    },
  });

  // 1. Initial clean sync sends once
  reporter.sync({ blocked: false, reason: '' });
  await flushMicrotasks();
  assert.deepEqual(sent, [{ blocked: false, reason: '' }]);

  // 2. While first IPC is still in flight, dirty -> AI streaming -> saved transitions happen;
  //    reporter must flush the latest final state once the first resolves.
  reporter.sync({ blocked: true, reason: 'battle_editor_dirty' });
  reporter.sync({ blocked: true, reason: 'battle_editor_dirty,ai_streaming' });
  resolveFirst();
  await reporter.whenIdle();
  assert.deepEqual(sent, [
    { blocked: false, reason: '' },
    { blocked: true, reason: 'battle_editor_dirty,ai_streaming' },
  ]);

  // 3. Duplicate sync is ignored
  reporter.sync({ blocked: true, reason: 'battle_editor_dirty,ai_streaming' });
  await reporter.whenIdle();
  assert.equal(sent.length, 2);

  // 4. Unblocking sends immediately
  reporter.sync({ blocked: false, reason: '' });
  await reporter.whenIdle();
  assert.deepEqual(sent[2], { blocked: false, reason: '' });
  reporter.stop();

  // 5. Transient transport failure leaves state unsent so next sync retries cleanly
  let shouldFail = true;
  const retrySent: Array<{ blocked: boolean; reason: string }> = [];
  const retryingReporter = new WebViewReclaimGuardReporter({
    send: async (blocked, reason) => {
      retrySent.push({ blocked, reason });
      if (shouldFail) throw new Error('plugin temporarily unavailable');
    },
  });
  retryingReporter.sync({ blocked: true, reason: 'ai_streaming' });
  await retryingReporter.whenIdle();
  assert.equal(retrySent.length, 1);

  shouldFail = false;
  retryingReporter.sync({ blocked: true, reason: 'ai_streaming' });
  await retryingReporter.whenIdle();
  assert.equal(retrySent.length, 2);
  retryingReporter.stop();
});

test('Item 6: reload re-hydration helpers suppress onboarding/welcome and skip auto-launch side effects while battle is active or restored from reclaim', () => {
  assert.equal(
    shouldSuppressStartupPrompts({ anyInstanceRunning: false, restoredFromReclaim: false }),
    false,
  );
  assert.equal(
    shouldSuppressStartupPrompts({ anyInstanceRunning: true, restoredFromReclaim: false }),
    true,
  );
  assert.equal(
    shouldSuppressStartupPrompts({ anyInstanceRunning: false, restoredFromReclaim: true }),
    true,
  );

  assert.equal(
    shouldSkipAutoLaunchSideEffects({
      anyBackendInstanceRunning: false,
      restoredFromReclaim: false,
    }),
    false,
  );
  assert.equal(
    shouldSkipAutoLaunchSideEffects({
      anyBackendInstanceRunning: true,
      restoredFromReclaim: false,
    }),
    true,
  );
  assert.equal(
    shouldSkipAutoLaunchSideEffects({
      anyBackendInstanceRunning: false,
      restoredFromReclaim: true,
    }),
    true,
  );

  const decoded = decodeWebViewReclaimStatus({
    enabled: true,
    blocked: true,
    reason: 'ai_streaming',
    reclaimed: false,
    mode: 'background_finish',
    reclaimCount: 3,
    restoredFromReclaim: true,
    delayMs: 60000,
  });
  assert.deepEqual(decoded, {
    available: true,
    enabled: true,
    blocked: true,
    reason: 'ai_streaming',
    reclaimed: false,
    mode: 'background_finish',
    reclaimCount: 3,
    restoredFromReclaim: true,
    delayMs: 60000,
  });

  const fallback = decodeWebViewReclaimStatus(null);
  assert.equal(fallback.available, false);
  assert.equal(fallback.enabled, true);
  assert.equal(fallback.mode, 'none');
});

test('Item 6: hydrateWebViewReclaimStatus deduplicates concurrent startup calls and settles restoredFromReclaim before launch side effects', async () => {
  useAndroidWebViewReclaimRestoreStore.getState().resetForTests();
  try {
    let invokeCount = 0;
    let resolveNative!: (value: unknown) => void;
    const runtime = {
      isAndroid: () => true,
      invoke: async (command: string) => {
        assert.equal(command, 'fgaa_android_webview_reclaim_status');
        invokeCount += 1;
        return new Promise((r) => {
          resolveNative = r;
        });
      },
    };

    // Simulate ProductShell and App concurrently calling hydrateWebViewReclaimStatus()
    // when a battle finished while WebView was reclaimed (`anyBackendInstanceRunning === false`,
    // `restoredFromReclaim === true`): only ONE native IPC runs and both callers see true!
    const p1 = hydrateWebViewReclaimStatus(runtime);
    const p2 = hydrateWebViewReclaimStatus(runtime);
    assert.equal(p1, p2);
    resolveNative({
      enabled: true,
      blocked: false,
      reason: '',
      reclaimed: false,
      mode: 'background_finish',
      reclaimCount: 1,
      restoredFromReclaim: true,
      delayMs: 60000,
    });
    const [status, status2] = await Promise.all([p1, p2]);
    assert.equal(invokeCount, 1);
    assert.equal(status.restoredFromReclaim, true);
    assert.equal(status2.restoredFromReclaim, true);
    assert.equal(useAndroidWebViewReclaimRestoreStore.getState().hydrated, true);
    assert.equal(useAndroidWebViewReclaimRestoreStore.getState().restoredFromReclaim, true);
    assert.equal(
      shouldSkipAutoLaunchSideEffects({
        anyBackendInstanceRunning: false,
        restoredFromReclaim: status.restoredFromReclaim,
      }),
      true,
    );

    // Subsequent default-runtime call returns cached hydrated result immediately without extra IPC.
    const cached = await hydrateWebViewReclaimStatus();
    assert.equal(cached.restoredFromReclaim, true);
    assert.equal(invokeCount, 1);

    // Native error degrades safely to restoredFromReclaim=false without throwing.
    useAndroidWebViewReclaimRestoreStore.getState().resetForTests();
    const errored = await hydrateWebViewReclaimStatus({
      isAndroid: () => true,
      invoke: async () => {
        throw new Error('older native host');
      },
    });
    assert.equal(errored.available, false);
    assert.equal(errored.restoredFromReclaim, false);
    assert.equal(useAndroidWebViewReclaimRestoreStore.getState().hydrated, true);
    assert.equal(useAndroidWebViewReclaimRestoreStore.getState().restoredFromReclaim, false);
  } finally {
    useAndroidWebViewReclaimRestoreStore.getState().resetForTests();
  }
});
