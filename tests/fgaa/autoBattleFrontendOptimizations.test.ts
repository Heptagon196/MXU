import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createServer, type ViteDevServer } from 'vite';
import { LruCache } from '../../src/utils/lruCache';
import type { ScreenshotTimerHost } from '../../src/hooks/useScreenshotStream';
import { isPageVisible, type VisibilityDocumentLike } from '../../src/utils/visibilityPolling';
import {
  clearChaldeaDetailCaches,
  fetchCeDetail,
  fetchCommandCodeDetail,
  fetchItemDetail,
  fetchMysticCodeDetail,
  fetchServantDetail,
  fetchServantLore,
  fetchSkillDetail,
  getChaldeaDetailCacheStats,
  CHALDEA_DETAIL_CACHE_LIMITS,
  trimChaldeaDetailCaches,
  useChaldeaDataStore,
} from '../../src/fgaa/chaldea/chaldeaDataStore';
import { triggerMemoryTrim } from '../../src/utils/memoryTrim';
import { computeTrimmedMountedPages, type MountedPagesMap } from '../../src/fgaa/productShellMemory';
import {
  clearLogsOnBackend,
  configureLogBatchingForTests,
  flushPendingLogs,
  logToStdout,
  pushLogToBackend,
  resetLogBatchingForTests,
  shouldForwardLogToStdout,
  type LogEntryDto,
} from '../../src/utils/logStdout';
import {
  DEFAULT_MAX_IN_MEMORY_RUNS,
  TelemetryStore,
} from '../../src/fgaa/telemetry/telemetryStore';
import { InMemoryTelemetryAdapter } from '../../src/fgaa/telemetry/telemetryBridge';
import type { RunBreakdownRecord } from '../../src/fgaa/telemetry/types';
import { ArtifactStore } from '../../src/fgaa/ai/artifactStore';
import { ChatSessionStore } from '../../src/fgaa/ai/chatSessionStore';

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
    },
  });
}

let viteServer: ViteDevServer;
let useScreenshotStreamMod: typeof import('../../src/hooks/useScreenshotStream');
let maaServiceMod: typeof import('../../src/services/maaService');
let appStoreMod: typeof import('../../src/stores/appStore');

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  useScreenshotStreamMod = (await viteServer.ssrLoadModule(
    '/src/hooks/useScreenshotStream.ts',
  )) as typeof import('../../src/hooks/useScreenshotStream');
  maaServiceMod = (await viteServer.ssrLoadModule(
    '/src/services/maaService.ts',
  )) as typeof import('../../src/services/maaService');
  appStoreMod = (await viteServer.ssrLoadModule(
    '/src/stores/appStore.ts',
  )) as typeof import('../../src/stores/appStore');
});

after(async () => {
  if (viteServer) {
    await viteServer.close();
  }
});

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');

function createFakeVisibilityDoc(initial: 'visible' | 'hidden' = 'visible') {
  const listeners = new Map<string, Set<() => void>>();
  const doc: VisibilityDocumentLike & {
    visibilityState: string;
    hidden: boolean;
    setVisibility: (state: 'visible' | 'hidden') => void;
    listenerCount: (type: string) => number;
  } = {
    visibilityState: initial,
    hidden: initial !== 'visible',
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    setVisibility(state) {
      doc.visibilityState = state;
      doc.hidden = state !== 'visible';
      for (const listener of [...(listeners.get('visibilitychange') ?? [])]) {
        listener();
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return doc;
}

function createFakeTimers() {
  let nextId = 1;
  let currentMs = 1_000;
  const scheduled = new Map<number, { fn: () => void; ms: number }>();

  const timers: ScreenshotTimerHost = {
    setTimeout(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      scheduled.delete(id as unknown as number);
    },
    now: () => currentMs,
  };

  return {
    timers,
    scheduled,
    advance(ms: number) {
      currentMs += ms;
    },
    runAll() {
      for (const [id, entry] of [...scheduled.entries()]) {
        scheduled.delete(id);
        entry.fn();
      }
    },
  };
}

// ============================================================================
// A2: Visibility gating on screenshot subscription & frame polling loop
// ============================================================================

const flushMicrotasks = async () => {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
};

test('A2: startVisibilityAwareScreenshotSubscription unsubscribes on hidden and re-subscribes on visible', async () => {
  const doc = createFakeVisibilityDoc('visible');
  const fake = createFakeTimers();
  const events: string[] = [];
  let seq = 0;

  const stop = useScreenshotStreamMod.startVisibilityAwareScreenshotSubscription({
    instanceId: 'inst-1',
    intervalMs: 200,
    createSubscriberId: () => `sub-${++seq}`,
    subscribe: async (id, subId, interval) => {
      events.push(`sub:${id}:${subId}:${interval}`);
    },
    unsubscribe: async (id, subId) => {
      events.push(`unsub:${id}:${subId}`);
    },
    doc,
    timers: fake.timers,
  });

  await flushMicrotasks();
  assert.deepEqual(events, ['sub:inst-1:sub-1:200']);
  assert.equal(fake.scheduled.size, 1);

  // Renew while visible reuses sub-1.
  fake.runAll();
  await flushMicrotasks();
  assert.deepEqual(events, ['sub:inst-1:sub-1:200', 'sub:inst-1:sub-1:200']);
  assert.equal(fake.scheduled.size, 1);

  // Transition visible -> hidden: immediately clears renew timer and unsubscribes sub-1.
  doc.setVisibility('hidden');
  await flushMicrotasks();
  assert.equal(fake.scheduled.size, 0);
  assert.deepEqual(events, [
    'sub:inst-1:sub-1:200',
    'sub:inst-1:sub-1:200',
    'unsub:inst-1:sub-1',
  ]);

  // Any timer flush while hidden produces zero subscribes.
  fake.runAll();
  await flushMicrotasks();
  assert.equal(events.length, 3);

  // Transition hidden -> visible: immediately re-subscribes with fresh subscriber ID.
  doc.setVisibility('visible');
  await flushMicrotasks();
  assert.deepEqual(events, [
    'sub:inst-1:sub-1:200',
    'sub:inst-1:sub-1:200',
    'unsub:inst-1:sub-1',
    'sub:inst-1:sub-2:200',
  ]);
  assert.equal(fake.scheduled.size, 1);

  stop();
  await flushMicrotasks();
  assert.equal(fake.scheduled.size, 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
  assert.equal(events[events.length - 1], 'unsub:inst-1:sub-2');
});

test('A2: startVisibilityAwareScreenshotSubscription & loop stay completely idle when mounted while hidden', async () => {
  const doc = createFakeVisibilityDoc('hidden');
  const fake = createFakeTimers();
  let subCalls = 0;
  let captureCalls = 0;
  const frames: Blob[] = [];

  const stopSub = useScreenshotStreamMod.startVisibilityAwareScreenshotSubscription({
    instanceId: 'inst-1',
    intervalMs: 200,
    subscribe: async () => {
      subCalls += 1;
    },
    unsubscribe: async () => {},
    doc,
    timers: fake.timers,
  });

  const stopLoop = useScreenshotStreamMod.startVisibilityAwareScreenshotLoop({
    intervalMs: 200,
    captureFrame: async () => {
      captureCalls += 1;
      return new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    },
    onFrame: (frame) => frames.push(frame),
    doc,
    timers: fake.timers,
  });

  await Promise.resolve();
  assert.equal(subCalls, 0);
  assert.equal(captureCalls, 0);
  assert.equal(frames.length, 0);
  assert.equal(fake.scheduled.size, 0);

  // Becoming visible starts both subscription and frame loop immediately.
  doc.setVisibility('visible');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(subCalls, 1);
  assert.equal(captureCalls, 1);
  assert.equal(frames.length, 1);

  stopSub();
  stopLoop();
});

test('A2: startVisibilityAwareScreenshotLoop ignores in-flight frame that resolves after becoming hidden', async () => {
  const doc = createFakeVisibilityDoc('visible');
  const fake = createFakeTimers();
  let resolveCapture: ((blob: Blob | null) => void) | null = null;
  const delivered: Blob[] = [];

  const stop = useScreenshotStreamMod.startVisibilityAwareScreenshotLoop({
    intervalMs: 200,
    captureFrame: () =>
      new Promise<Blob | null>((resolve) => {
        resolveCapture = resolve;
      }),
    onFrame: (frame) => delivered.push(frame),
    doc,
    timers: fake.timers,
  });

  assert.ok(resolveCapture);
  // Hide document BEFORE the in-flight capture resolves.
  doc.setVisibility('hidden');
  resolveCapture!(new Blob([new Uint8Array([9, 8, 7])], { type: 'image/png' }));
  await Promise.resolve();
  await Promise.resolve();

  // Must neither deliver stale frame nor schedule another poll timer.
  assert.equal(delivered.length, 0);
  assert.equal(fake.scheduled.size, 0);

  stop();
});

test('A2: ScreenshotPanel, DashboardView, and App wire automationVisible & mobile hidden auto-close', () => {
  const appSrc = readFileSync(resolve(mxuRoot, 'src/App.tsx'), 'utf8');
  const panelSrc = readFileSync(resolve(mxuRoot, 'src/components/ScreenshotPanel.tsx'), 'utf8');
  const dashSrc = readFileSync(resolve(mxuRoot, 'src/components/DashboardView.tsx'), 'utf8');

  assert.match(appSrc, /<LazyDashboardView\s+automationVisible=\{automationVisible\}\s*\/>/);
  assert.match(appSrc, /<ScreenshotPanel[\s\S]*?automationVisible=\{automationVisible\}/);
  assert.match(appSrc, /setMobileScreenshotOpen\(false\)/);
  assert.match(appSrc, /<LogsPanel\s+active=\{automationVisible\}\s*\/>/);
  assert.match(panelSrc, /automationVisible\s*&&\s*isDocumentVisible/);
  assert.match(dashSrc, /isConnected\s*&&\s*isStreaming\s*&&\s*automationVisible/);
});

// ============================================================================
// B4: Bounded LRU caches (LruCache + chaldeaDataStore) & ProductShell tab trim
// ============================================================================

test('B4: LruCache enforces maxEntries, promotes on get/set, and trims cleanly', () => {
  const cache = new LruCache<string, number>(3);
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);

  // Touch 'a' so 'b' becomes LRU.
  assert.equal(cache.get('a'), 1);
  cache.set('d', 4);

  assert.equal(cache.size, 3);
  assert.equal(cache.has('b'), false);
  assert.equal(cache.has('a'), true);
  assert.equal(cache.has('c'), true);
  assert.equal(cache.has('d'), true);

  // trim(1) keeps only the most recently inserted/used key ('d').
  assert.equal(cache.trim(1), 2);
  assert.equal(cache.size, 1);
  assert.equal(cache.get('d'), 4);

  assert.equal(cache.trim(0), 1);
  assert.equal(cache.size, 0);
});

test('B4: chaldeaDataStore bounds all 7 detail caches via LRU and trims on visibility/memory trim', async () => {
  clearChaldeaDetailCaches();
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCount += 1;
    const url = String(input);
    return {
      ok: true,
      json: async () => ({ id: fetchCount, url }),
    } as unknown as Response;
  }) as typeof fetch;

  try {
    // Fill servant cache beyond its cap (64).
    const servantLimit = CHALDEA_DETAIL_CACHE_LIMITS.servant;
    assert.ok(servantLimit >= 64 && servantLimit <= 128);

    for (let id = 1; id <= servantLimit; id += 1) {
      await fetchServantDetail(id, { region: 'cn', lang: 'zh-CN' });
    }
    assert.equal(getChaldeaDetailCacheStats().servant, servantLimit);
    const fetchesBeforeHit = fetchCount;

    // Access servant 1 -> cache hit & promoted to MRU.
    await fetchServantDetail(1, { region: 'cn', lang: 'zh-CN' });
    assert.equal(fetchCount, fetchesBeforeHit);

    // Insert servantLimit + 1 -> evicts servant 2 (LRU), keeps servant 1 (MRU).
    await fetchServantDetail(servantLimit + 1, { region: 'cn', lang: 'zh-CN' });
    assert.equal(getChaldeaDetailCacheStats().servant, servantLimit);

    const beforeCheck1 = fetchCount;
    await fetchServantDetail(1, { region: 'cn', lang: 'zh-CN' });
    assert.equal(fetchCount, beforeCheck1, 'MRU servant 1 must remain cached');

    await fetchServantDetail(2, { region: 'cn', lang: 'zh-CN' });
    assert.equal(fetchCount, beforeCheck1 + 1, 'LRU servant 2 must have been evicted');

    // Populate remaining 6 caches as well.
    await fetchSkillDetail(101, { region: 'cn', lang: 'zh-CN' });
    await fetchCeDetail(201, { region: 'cn', lang: 'zh-CN' });
    await fetchItemDetail(301, { region: 'cn', lang: 'zh-CN' });
    await fetchMysticCodeDetail(401, { region: 'cn', lang: 'zh-CN' });
    await fetchCommandCodeDetail(501, { region: 'cn', lang: 'zh-CN' });
    await fetchServantLore(601, false, { region: 'cn', lang: 'zh-CN' });

    assert.ok(getChaldeaDetailCacheStats().total >= servantLimit + 6);

    // Desktop non-battle hidden trim keeps up to 16 per cache.
    const trimmedPartial = useChaldeaDataStore.getState().trimCaches({ keepPerCache: 16 });
    assert.ok(trimmedPartial > 0);
    assert.equal(getChaldeaDetailCacheStats().servant, 16);

    // Android / active-battle memory trim clears all 7 caches completely.
    triggerMemoryTrim({ reason: 'hidden', android: true, battleRunning: true });
    assert.equal(getChaldeaDetailCacheStats().total, 0);

    // Direct trimChaldeaDetailCaches helper returns 0 when already empty.
    assert.equal(trimChaldeaDetailCaches(0), 0);
  } finally {
    globalThis.fetch = originalFetch;
    clearChaldeaDetailCaches();
  }
});

test('B4: computeTrimmedMountedPages protects automation, dirty battle, drawer portals, and active AI streams', () => {
  const allMounted: MountedPagesMap = {
    chaldea: true,
    automation: true,
    battle: true,
    assistant: true,
    logs: true,
    settings: true,
  };

  // 1. Desktop visible: keeps all visited tabs mounted for smooth UX.
  const desktopVisible = computeTrimmedMountedPages(allMounted, {
    activePage: 'automation',
    android: false,
    documentHidden: false,
    battleRunning: false,
    battleDirty: false,
    hasRecoveryDraft: false,
    drawerOpen: false,
    assistantStreaming: false,
  });
  assert.equal(desktopVisible, allMounted);

  // 2. Desktop hidden while on settings: keeps automation + active settings + clean battle (not battling),
  //    unmounts inactive chaldea/logs/assistant.
  const desktopHidden = computeTrimmedMountedPages(allMounted, {
    activePage: 'settings',
    android: false,
    documentHidden: true,
    battleRunning: true,
    battleDirty: false,
    hasRecoveryDraft: false,
    drawerOpen: false,
    assistantStreaming: false,
  });
  assert.equal(desktopHidden.automation, true);
  assert.equal(desktopHidden.settings, true);
  assert.equal(desktopHidden.chaldea, false);
  assert.equal(desktopHidden.logs, false);
  assert.equal(desktopHidden.assistant, false);
  assert.equal(desktopHidden.battle, false);

  // 3. Android hidden while actively battling on chaldea landing page:
  //    NEVER unmounts automation; unmounts chaldea, logs, assistant, settings, clean battle.
  const androidHiddenBattle = computeTrimmedMountedPages(allMounted, {
    activePage: 'chaldea',
    android: true,
    documentHidden: true,
    battleRunning: true,
    battleDirty: false,
    hasRecoveryDraft: false,
    drawerOpen: false,
    assistantStreaming: false,
  });
  assert.deepEqual(androidHiddenBattle, {
    chaldea: false,
    automation: true,
    battle: false,
    assistant: false,
    logs: false,
    settings: false,
  });

  // 4. Android hidden with dirty battle editor & streaming assistant: NEVER unmounts dirty battle or streaming AI!
  const androidProtected = computeTrimmedMountedPages(allMounted, {
    activePage: 'chaldea',
    android: true,
    documentHidden: true,
    battleRunning: true,
    battleDirty: true,
    hasRecoveryDraft: false,
    drawerOpen: false,
    assistantStreaming: true,
  });
  assert.equal(androidProtected.automation, true);
  assert.equal(androidProtected.battle, true);
  assert.equal(androidProtected.assistant, true);
  assert.equal(androidProtected.chaldea, false);
  assert.equal(androidProtected.logs, false);
  assert.equal(androidProtected.settings, false);

  // 5. Android drawer open: preserves battle and settings portal targets.
  const androidDrawer = computeTrimmedMountedPages(allMounted, {
    activePage: 'automation',
    android: true,
    documentHidden: false,
    battleRunning: true,
    battleDirty: false,
    hasRecoveryDraft: false,
    drawerOpen: true,
    assistantStreaming: false,
  });
  assert.equal(androidDrawer.automation, true);
  assert.equal(androidDrawer.battle, true);
  assert.equal(androidDrawer.settings, true);
  assert.equal(androidDrawer.chaldea, false);
  assert.equal(androidDrawer.logs, false);
  assert.equal(androidDrawer.assistant, false);
});

// ============================================================================
// B8: Log batching & flush, stdout skip, appStore pruning, LogsPanel gating,
//     TelemetryStore cap, ArtifactStore & ChatSessionStore caps
// ============================================================================

test('B8: logStdout coalesces push_logs in 250ms window, falls back to push_log, skips stdout on Android/release, and flushes synchronously', async () => {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const makeEntry = (id: string): LogEntryDto => ({
    id,
    timestamp: new Date().toISOString(),
    type: 'info',
    message: `msg-${id}`,
  });

  try {
    // 1. Default release/non-dev or Android skips stdout.
    resetLogBatchingForTests();
    configureLogBatchingForTests({
      flushIntervalMs: 30,
      isTauri: true,
      allowStdout: false,
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
      },
    });
    assert.equal(shouldForwardLogToStdout(), false);
    logToStdout('should-be-skipped');
    pushLogToBackend('inst-a', makeEntry('1'));
    pushLogToBackend('inst-a', makeEntry('2'));
    pushLogToBackend('inst-a', makeEntry('3'));

    // Before timer fires, zero IPC calls have been emitted.
    assert.equal(calls.length, 0);

    // Wait for batch timer flush.
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'push_logs');
    assert.equal(calls[0].args?.instanceId, 'inst-a');
    assert.equal((calls[0].args?.entries as LogEntryDto[]).length, 3);

    // 2. Synchronous flush (task finish / beforeunload) emits immediately without waiting for timer,
    //    and coalesces stdout lines when allowStdout is enabled.
    calls.length = 0;
    configureLogBatchingForTests({ allowStdout: true });
    logToStdout('line-1');
    logToStdout('line-2');
    pushLogToBackend('inst-a', makeEntry('4'));
    pushLogToBackend('inst-a', makeEntry('5'));

    // Initiate flush synchronously — invoke must be called immediately before awaiting!
    const flushPromise = flushPendingLogs();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].cmd, 'log_to_stdout');
    assert.equal(calls[0].args?.message, 'line-1\nline-2');
    assert.equal(calls[1].cmd, 'push_logs');
    assert.equal((calls[1].args?.entries as LogEntryDto[]).length, 2);
    await flushPromise;

    // 3. clearLogsOnBackend drops pending buffered entries for that instance.
    calls.length = 0;
    pushLogToBackend('inst-clear', makeEntry('c1'));
    clearLogsOnBackend('inst-clear');
    await flushPendingLogs();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'clear_instance_logs');
    assert.equal(calls[0].args?.instanceId, 'inst-clear');

    // 4. Safe fallback to `push_log` if host does not support `push_logs`.
    resetLogBatchingForTests();
    calls.length = 0;
    configureLogBatchingForTests({
      flushIntervalMs: 500,
      isTauri: true,
      allowStdout: false,
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'push_logs') {
          throw new Error('unknown command push_logs');
        }
      },
    });
    pushLogToBackend('inst-fb', makeEntry('f1'));
    pushLogToBackend('inst-fb', makeEntry('f2'));
    await flushPendingLogs();

    assert.deepEqual(
      calls.map((c) => c.cmd),
      ['push_logs', 'push_log', 'push_log'],
    );

    // Subsequent batch remembers fallback and sends `push_log` directly.
    calls.length = 0;
    pushLogToBackend('inst-fb', makeEntry('f3'));
    pushLogToBackend('inst-fb', makeEntry('f4'));
    await flushPendingLogs();
    assert.deepEqual(
      calls.map((c) => c.cmd),
      ['push_log', 'push_log'],
    );
  } finally {
    resetLogBatchingForTests();
  }
});

test('B8: appStore prunes resIdToName, resBatchInfo, taskIdToName, entryToTaskName on clear & bounds growth', () => {
  const { useAppStore } = appStoreMod;
  const store = useAppStore.getState();

  // Populate bounded registries past cap (64 / 128).
  for (let i = 1; i <= 100; i += 1) {
    store.registerResIdName(i, `res-${i}`);
  }
  store.registerResBatch(Array.from({ length: 80 }, (_, idx) => 1000 + idx));
  for (let i = 1; i <= 160; i += 1) {
    store.registerTaskIdName(i, `task-${i}`);
  }
  for (let i = 1; i <= 90; i += 1) {
    store.registerEntryTaskName(`entry-${i}`, `Entry ${i}`);
  }

  let s = useAppStore.getState();
  assert.ok(Object.keys(s.resIdToName).length <= 64);
  assert.ok(Object.keys(s.resBatchInfo).length <= 64);
  assert.ok(Object.keys(s.taskIdToName).length <= 128);
  assert.ok(Object.keys(s.entryToTaskName).length <= 64);

  // Set up two instances: inst-2 is still running, inst-1 clears task status.
  useAppStore.setState({
    instances: [
      { id: 'inst-1', name: 'One', selectedTasks: [], isRunning: false },
      { id: 'inst-2', name: 'Two', selectedTasks: [], isRunning: true },
    ],
    maaTaskIdMapping: {
      'inst-1': { 501: 'sel-1' },
      'inst-2': { 502: 'sel-2' },
    },
    taskIdToName: { 501: 'Task One', 502: 'Task Two' },
    entryToTaskName: { Battle: 'AutoBattle' },
    instanceConnectionStatus: {
      'inst-1': 'Connected',
      'inst-2': 'Disconnected',
    },
  });

  useAppStore.getState().clearTaskRunStatus('inst-1');
  s = useAppStore.getState();
  assert.equal(s.taskIdToName[501], undefined, 'Cleared instance taskId must be pruned');
  assert.equal(s.taskIdToName[502], 'Task Two', 'Other running instance taskId must be preserved');

  // Once no other instance is running or connected, clearControllerRuntimeState prunes all 4 maps.
  useAppStore.setState({
    instances: [{ id: 'inst-1', name: 'One', selectedTasks: [], isRunning: false }],
    maaTaskIdMapping: { 'inst-1': { 501: 'sel-1' } },
    instanceConnectionStatus: { 'inst-1': 'Connected' },
  });
  useAppStore.getState().clearControllerRuntimeState('inst-1');
  s = useAppStore.getState();
  assert.equal(Object.keys(s.taskIdToName).length, 0);
  assert.equal(Object.keys(s.entryToTaskName).length, 0);
  assert.equal(Object.keys(s.resIdToName).length, 0);
  assert.equal(Object.keys(s.resBatchInfo).length, 0);
});

test('B8: LogsPanel pauses instanceLogs subscription while hidden and re-subscribes when visible', () => {
  const doc = createFakeVisibilityDoc('hidden');
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  let stateChangeCallbacks: Array<() => void> = [];

  const mockStoreState = {
    sidePanelExpanded: true,
    toggleSidePanelExpanded: () => {},
    activeInstanceId: 'inst-1',
    instances: [],
    cachedAdbDevices: [],
    instanceLogs: { 'inst-1': [] as Array<{ id: string; timestamp: Date; type: string; message: string }> },
    clearLogs: () => {},
    setMaxLogsPerInstance: () => {},
  };

  const useAppStoreMock = Object.assign(
    (selector?: (s: typeof mockStoreState) => unknown) =>
      selector ? selector(mockStoreState) : mockStoreState,
    {
      getState: () => mockStoreState,
      setState: () => {},
      subscribe: (_selector: unknown, _listener: unknown) => {
        subscribeCalls += 1;
        return () => {
          unsubscribeCalls += 1;
        };
      },
    },
  );

  const cleanups: Array<() => void> = [];
  const stateValues: unknown[] = [];
  let hookCursor = 0;
  const reactStub = {
    Fragment: Symbol('Fragment'),
    useState<T>(initial: T | (() => T)) {
      const idx = hookCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        stateValues[idx] =
          typeof next === 'function' ? (next as (prev: T) => T)(stateValues[idx] as T) : next;
        for (const cb of [...stateChangeCallbacks]) cb();
      };
      return [stateValues[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      return { current: initial };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useMemo<T>(fn: () => T) {
      return fn();
    },
    useLayoutEffect(effect: () => void | (() => void)) {
      const cleanup = effect();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    useEffect(effect: () => void | (() => void)) {
      const cleanup = effect();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
  };

  const source = readFileSync(resolve(mxuRoot, 'src/components/LogsPanel.tsx'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });

  const exportsObj: Record<string, unknown> = {};
  const noop = () => null;
  const modules: Record<string, unknown> = {
    react: reactStub,
    'react/jsx-runtime': { jsx: noop, jsxs: noop, Fragment: reactStub.Fragment },
    'react-i18next': { useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }) },
    'lucide-react': {
      Eraser: noop,
      Copy: noop,
      ChevronUp: noop,
      ChevronDown: noop,
      Archive: noop,
      Trash2: noop,
      Sparkles: noop,
    },
    clsx: { __esModule: true, default: (...args: unknown[]) => args.filter(Boolean).join(' ') },
    '@tauri-apps/api/core': { invoke: async () => 0 },
    './app/InspectorHeader': { InspectorHeader: noop },
    './skins/BuiltinSkinDecor': { BuiltinSkinDecor: noop },
    '@/stores/appStore': { useAppStore: useAppStoreMock },
    './ContextMenu': {
      ContextMenu: noop,
      useContextMenu: () => ({ state: { isOpen: false, items: [], position: { x: 0, y: 0 } }, show: noop, hide: noop }),
    },
    '@/utils/paths': { isTauri: () => false },
    '@/utils/useExportLogs': {
      useExportLogs: () => ({
        exportModal: { show: false, status: 'idle', zipPath: null, error: null },
        handleExportLogs: noop,
        closeExportModal: noop,
        openExportedFile: noop,
      }),
    },
    './settings/ExportLogsModal': { ExportLogsModal: noop },
    '@/hooks/useIsMobile': { useIsMobile: () => false },
    '@/hooks/useDocumentVisibility': { useDocumentVisibility: () => isPageVisible(doc) },
    '@/utils/logger': { getCurrentLogFileName: () => 'mxu.log', loggers: { ui: { warn: noop } } },
    '@/utils/logStdout': { getAllLogsFromBackend: async () => ({}) },
    '@/utils/runtimeLogMerge': { mergeRuntimeLogs: () => ({}) },
    '@/services/runHistoryService': { clearRunHistory: async () => {}, SHOW_RUN_LOGS_EVENT: 'show-run-logs' },
    './ConfirmDialog': { ConfirmDialog: noop },
    './LogLine': { LogDivider: noop, LogLine: noop },
    './RunHistoryView': { RunHistoryView: noop },
    '@/fgaa/ai/IncidentLogView': { IncidentLogView: noop },
    '@/fgaa/ai/incidentRecorder': { sanitizeIncidentText: (s: string) => s },
    '@/fgaa/shellNavigationStore': { useShellNavigationStore: { getState: () => ({ openAiWithPrompt: noop }) } },
  };

  runInNewContext(outputText, {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected require: ${id}`);
      return modules[id];
    },
    window: { addEventListener: noop, removeEventListener: noop },
    document: doc,
    navigator: { clipboard: { writeText: noop } },
    Date,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    Number,
    String,
    Boolean,
    Math,
    Promise,
    Error,
  });

  const LogsPanel = exportsObj.LogsPanel as (props?: { active?: boolean }) => unknown;

  // Render while document is hidden: must NOT subscribe to instanceLogs.
  hookCursor = 0;
  LogsPanel({ active: true });
  assert.equal(subscribeCalls, 0);

  // Render while document is visible but tab is inactive (`active: false`): must NOT subscribe.
  doc.setVisibility('visible');
  for (const fn of cleanups.splice(0)) fn();
  hookCursor = 0;
  LogsPanel({ active: false });
  assert.equal(subscribeCalls, 0);

  // Render while document is visible AND tab is active: subscribes once!
  for (const fn of cleanups.splice(0)) fn();
  hookCursor = 0;
  LogsPanel({ active: true });
  assert.equal(subscribeCalls, 1);

  for (const fn of cleanups.splice(0)) fn();
  assert.equal(unsubscribeCalls, 1);
});

test('B8: TelemetryStore caps in-memory runs window at 500 while preserving full adapter history on demand', async () => {
  const adapter = new InMemoryTelemetryAdapter({ maxLines: 20_000 });
  const baseTs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const makeRun = (i: number): RunBreakdownRecord => ({
    schemaVersion: 1,
    runId: `run-${i}`,
    profileId: 'prof-1',
    server: 'CN',
    deviceClass: 'windows_emu',
    questId: 'q-1',
    planId: 'p-1',
    planFingerprint: 'fp-1',
    startedAt: baseTs + i * 60_000,
    outcome: 'completed',
    turnsActual: 3,
    turnsPlanned: 3,
    supportRefreshCount: 0,
    supportScrollCount: 1,
    phasesMs: {
      navigation: 0,
      supportSearch: 5_000,
      skillPhase: 20_000,
      attackAndNp: 50_000,
      followupExtra: 0,
      settlement: 15_000,
    },
  });

  // Seed 620 runs directly into persistence adapter.
  for (let i = 1; i <= 620; i += 1) {
    await adapter.appendRun(makeRun(i));
  }

  const store = new TelemetryStore(adapter);
  assert.equal(store.getInMemoryRunLimit(), DEFAULT_MAX_IN_MEMORY_RUNS);
  await store.hydrate();

  // In-memory window holds latest 500 runs (run-121 .. run-620), while stats report full 620 on disk.
  assert.equal(store.getRuns().length, 500);
  assert.equal(store.getRuns()[0].runId, 'run-121');
  assert.equal(store.getRuns()[499].runId, 'run-620');
  assert.equal(store.getCachedStorageStats().runCount, 620);

  // Recording 25 more runs keeps in-memory window capped at 500, while persistence holds 645.
  for (let i = 621; i <= 645; i += 1) {
    await store.recordRun(makeRun(i));
  }
  assert.equal(store.getRuns().length, 500);
  assert.equal(store.getRuns()[0].runId, 'run-146');
  assert.equal(store.getRuns()[499].runId, 'run-645');
  assert.equal(store.getCachedStorageStats().runCount, 645);

  // Explicit on-demand queryRuns() still returns full persisted history without bloating JS heap!
  const full = await store.queryRuns();
  assert.equal(full.runs.length, 645);
  assert.equal(store.getRuns().length, 500);
  assert.equal(store.getRuns()[0].runId, 'run-146');
});

test('B8: ArtifactStore enforces LRU cap, prefers evicting stale entries, and supports trim()', () => {
  const scope = { profileId: 'p1', region: 'CN' as const };
  const store = new ArtifactStore({ maxEntries: 3 });

  const r1 = store.put({ type: 'ACCOUNT_SNAPSHOT', scope, summary: 's1', data: { n: 1 }, source: 'test' });
  const r2 = store.put({
    type: 'BATTLE_SCRIPT',
    scope,
    summary: 's2',
    data: { n: 2 },
    source: 'test',
    dependencies: [{ refId: r1.refId, version: r1.version }],
  });
  const r3 = store.put({ type: 'RECOMMENDATION', scope, summary: 's3', data: { n: 3 }, source: 'test' });

  // Updating r1 marks dependent r2 as stale!
  store.put({ refId: r1.refId, type: 'ACCOUNT_SNAPSHOT', scope, summary: 's1-v2', data: { n: 11 }, source: 'test' });
  assert.equal(store.getRef(r2.refId, scope).stale, true);

  // Adding a 4th artifact evicts stale r2 first even though r3 was older than r2's read.
  const r4 = store.put({ type: 'PLAN', scope, summary: 's4', data: { n: 4 }, source: 'test' });
  assert.equal(store.size, 3);
  assert.throws(() => store.get(r2.refId, scope), /ARTIFACT_NOT_FOUND/);
  assert.equal(store.get<{ n: number }>(r1.refId, scope).data.n, 11);
  assert.equal(store.get<{ n: number }>(r3.refId, scope).data.n, 3);
  assert.equal(store.get<{ n: number }>(r4.refId, scope).data.n, 4);

  // trim(1) keeps only the single MRU entry (r4).
  assert.equal(store.trim(1), 2);
  assert.equal(store.size, 1);
  assert.equal(store.get<{ n: number }>(r4.refId, scope).data.n, 4);
});

test('B8: ChatSessionStore bounds sessions and strips base64 previewUrl attachments on trim while preserving drafts & streaming nodes', () => {
  const scopeA = { profileId: 'pA', region: 'CN' as const };
  const scopeB = { profileId: 'pB', region: 'JP' as const };
  const store = new ChatSessionStore({ maxSessions: 3, maxTotalPreviewBytes: 2_000 });

  const s1 = store.createSession({ scope: scopeA, firstPromptTitle: 'S1' });
  store.togglePin(s1.sessionId); // Pinned session must not be evicted.
  const s2 = store.createSession({ scope: scopeA, firstPromptTitle: 'S2' });
  const s3 = store.createSession({ scope: scopeB, firstPromptTitle: 'S3' });

  // Attach large base64 previewUrl on completed message + unsent draft attachment.
  const bigPreview = `data:image/png;base64,${'A'.repeat(1_500)}`;
  store.appendMessage(s1.sessionId, {
    parentId: null,
    role: 'user',
    content: 'look at screenshot 1',
    status: 'completed',
    attachments: [
      {
        id: 'att-1',
        name: 'shot1.png',
        mimeType: 'image/png',
        sizeBytes: 1500,
        previewUrl: bigPreview,
        willSendToModel: true,
        uploadStatus: 'ready',
      },
    ],
  });
  store.updateDraft(s1.sessionId, 'draft text', [
    {
      id: 'draft-att',
      name: 'draft.png',
      mimeType: 'image/png',
      sizeBytes: 1500,
      previewUrl: bigPreview,
      willSendToModel: true,
      uploadStatus: 'ready',
    },
  ]);

  // Active streaming node on s2 keeps its previewUrl during trim.
  store.appendMessage(s2.sessionId, {
    parentId: null,
    role: 'assistant',
    content: 'streaming...',
    runId: 'run-live',
    status: 'streaming',
    attachments: [
      {
        id: 'stream-att',
        name: 'live.png',
        mimeType: 'image/png',
        sizeBytes: 1500,
        previewUrl: bigPreview,
        willSendToModel: true,
        uploadStatus: 'ready',
      },
    ],
  });
  assert.equal(store.hasActiveStreams(), true);

  // Creating 4th session evicts non-pinned, non-streaming s3 (preserving pinned s1 & streaming s2).
  const s4 = store.createSession({ scope: scopeA, firstPromptTitle: 'S4' });
  assert.equal(store.size, 3);
  assert.equal(store.getSession(s3.sessionId), null);
  assert.ok(store.getSession(s1.sessionId));
  assert.ok(store.getSession(s2.sessionId));
  assert.ok(store.getSession(s4.sessionId));

  // trimTransientMedia strips completed historical data: previewUrl, preserves draftAttachments & streaming node.
  const stripped = store.trimTransientMedia();
  assert.equal(stripped, 1);

  const s1After = store.getSession(s1.sessionId)!;
  const s1Nodes = Object.values(s1After.nodes);
  assert.equal(s1Nodes[0].attachments?.[0].previewUrl, undefined);
  assert.equal(s1After.draftAttachments[0].previewUrl, bigPreview);

  const s2After = store.getSession(s2.sessionId)!;
  const s2Nodes = Object.values(s2After.nodes);
  assert.equal(s2Nodes[0].attachments?.[0].previewUrl, bigPreview);

  // With persistence attached, trimMemory preserves all sessions in keepScope so disk history is never lost.
  const persisted = new Map<string, string>();
  const persistStore = new ChatSessionStore({
    maxSessions: 10,
    persistence: {
      loadNamespace: async (scope, ns) => persisted.get(`${scope.profileId}:${scope.region}:${ns}`) ?? null,
      saveNamespace: async (scope, ns, json) => {
        persisted.set(`${scope.profileId}:${scope.region}:${ns}`, json);
      },
      deleteNamespace: async (scope, ns) => {
        persisted.delete(`${scope.profileId}:${scope.region}:${ns}`);
      },
    },
  });
  persistStore.createSession({ scope: scopeA, firstPromptTitle: 'A1' });
  persistStore.createSession({ scope: scopeA, firstPromptTitle: 'A2' });
  persistStore.createSession({ scope: scopeB, firstPromptTitle: 'B1' });
  persistStore.createSession({ scope: scopeB, firstPromptTitle: 'B2' });

  const trimmed = persistStore.trimMemory({ keepScope: scopeA, maxSessions: 2 });
  assert.equal(trimmed.evictedSessions, 2);
  assert.equal(persistStore.listSessions(scopeA).length, 2, 'Active scope sessions must be preserved');
  assert.equal(persistStore.listSessions(scopeB).length, 0, 'Inactive scope sessions evicted from memory');
});

// ============================================================================
// C5: Binary `tauri::ipc::Response` decoding with legacy Base64 string fallback
// ============================================================================

test('C5: decodeCachedImagePayload handles ArrayBuffer, Uint8Array sub-view, number[], Base64 string, and empty values', async () => {
  const { decodeCachedImagePayload } = maaServiceMod;
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // 1. ArrayBuffer (primary Tauri v2 binary `tauri::ipc::Response` path)
  const abBlob = decodeCachedImagePayload(pngHeader.buffer.slice(0));
  assert.ok(abBlob instanceof Blob);
  assert.equal(abBlob.type, 'image/png');
  assert.deepEqual(new Uint8Array(await abBlob.arrayBuffer()), pngHeader);

  // 2. Uint8Array sub-view with non-zero byteOffset
  const padded = new Uint8Array(16);
  padded.set(pngHeader, 4);
  const subView = padded.subarray(4, 12);
  const viewBlob = decodeCachedImagePayload(subView);
  assert.ok(viewBlob instanceof Blob);
  assert.deepEqual(new Uint8Array(await viewBlob.arrayBuffer()), pngHeader);

  // 3. Plain number[] fallback
  const arrBlob = decodeCachedImagePayload(Array.from(pngHeader));
  assert.ok(arrBlob instanceof Blob);
  assert.deepEqual(new Uint8Array(await arrBlob.arrayBuffer()), pngHeader);

  // 4. Legacy Base64 data URL string fallback (unit tests / older mocks)
  const b64 = Buffer.from(pngHeader).toString('base64');
  const strBlob = decodeCachedImagePayload(`data:image/png;base64,${b64}`);
  assert.ok(strBlob instanceof Blob);
  assert.equal(strBlob.type, 'image/png');
  assert.deepEqual(new Uint8Array(await strBlob.arrayBuffer()), pngHeader);

  // 5. Empty / nullish inputs return null cleanly
  assert.equal(decodeCachedImagePayload(new ArrayBuffer(0)), null);
  assert.equal(decodeCachedImagePayload(new Uint8Array(0)), null);
  assert.equal(decodeCachedImagePayload([]), null);
  assert.equal(decodeCachedImagePayload(''), null);
  assert.equal(decodeCachedImagePayload(null), null);
  assert.equal(decodeCachedImagePayload(undefined), null);
});
