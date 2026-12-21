import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHALDEA_DATA_STATUS_EVENT,
  useChaldeaDataStore,
  type ChaldeaDataStatus,
  type WikiIndexPayload,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';
import {
  DEFAULT_ACCELERATOR_CONFIG,
  resolveUnifiedBootGate,
  useAutomationComponentStore,
  type AutomationComponentStatus,
  type ComponentActionResult,
} from '../../src/fgaa/automationComponent.ts';
import { useHostReadinessStore } from '../../src/fgaa/hostReadinessStore.ts';

function makeChaldeaStatus(overrides: Partial<ChaldeaDataStatus> = {}): ChaldeaDataStatus {
  return {
    phase: 'missing',
    ready: false,
    hasCache: false,
    dataVersion: 0,
    updatedUtc: '',
    progress: 0,
    completedFiles: 0,
    totalFiles: 0,
    currentFile: '',
    detail: '尚未下载图鉴数据',
    error: null,
    mirrorCn: true,
    atlasMirrorCn: true,
    servantCount: 0,
    ceCount: 0,
    itemCount: 0,
    mcCount: 0,
    ccCount: 0,
    cacheSizeBytes: 0,
    ...overrides,
  };
}

function makeWikiIndex(dataVersion = 20261221): WikiIndexPayload {
  return {
    dataVersion,
    updatedUtc: '2026-12-21T00:00:00Z',
    atlasMirrorCn: true,
    servants: [
      {
        id: 100100,
        collectionNo: 2,
        nameCn: '阿尔托莉雅·潘德拉贡',
        nameJp: 'アルトリア・ペンドラゴン',
        nameEn: 'Altria Pendragon',
        aliases: ['呆毛王'],
        classId: 1,
        className: 'Saber',
        rarity: 5,
        cost: 16,
        cards: [1, 1, 2, 2, 3],
        npCard: 2,
        npType: 'aoe',
        atkMax: 11221,
        hpMax: 15150,
        gender: 'female',
        attribute: 'earth',
        icon: null,
        classIcon: null,
        obtain: '圣晶石召唤',
        svtType: 'normal',
        shardFile: 'servants.json',
      },
    ],
    craftEssences: [],
    items: [],
    mysticCodes: [],
    commandCodes: [],
    classNames: { '1': 'Saber' },
  };
}

function makeAutoStatus(
  overrides: Partial<AutomationComponentStatus> = {},
): AutomationComponentStatus {
  return {
    componentId: 'automation-core',
    state: 'missing',
    platform: 'android',
    arch: 'aarch64',
    targetVersion: 'v6.1.0-rc.1-ocr-dabcd468',
    maaVersion: 'v6.1.0-rc.1',
    ocrRevision: 'dabcd468',
    installedVersion: null,
    previousVersion: null,
    canRollback: false,
    maaDir: null,
    ocrResourceDir: null,
    downloadTotalBytes: 80 * 1024 * 1024,
    installedDiskBytes: 0,
    maaLoaded: false,
    maaLoadedVersion: null,
    requiresRestart: false,
    activeRouteLabel: null,
    activeRouteThirdParty: false,
    missingFiles: [],
    corruptFiles: [],
    lastError: null,
    failures: [],
    accelerator: { ...DEFAULT_ACCELERATOR_CONFIG },
    hasResumableCache: false,
    ...overrides,
  };
}

interface MockTauriEnv {
  emit: (eventName: string, payload: unknown) => void;
}

function withMockTauriEnv<T>(
  handler: (cmd: string, args?: Record<string, unknown>) => unknown | Promise<unknown>,
  run: (env: MockTauriEnv) => Promise<T>,
  options?: { android?: boolean },
): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  let nextCbId = 1;
  const callbacks = new Map<number, (payload: unknown) => void>();
  const eventCallbacks = new Map<string, Set<number>>();

  const mockWindow: Record<string, unknown> = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'plugin:event|listen') {
          const custom = await handler(cmd, args);
          if (custom !== undefined) return custom;
          const eventName = String(args?.event ?? '');
          const cbId = Number(args?.handler ?? 0);
          if (!eventCallbacks.has(eventName)) {
            eventCallbacks.set(eventName, new Set());
          }
          eventCallbacks.get(eventName)!.add(cbId);
          return cbId;
        }
        return handler(cmd, args);
      },
      transformCallback: (cb: (payload: unknown) => void) => {
        const id = nextCbId++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (eventName: string, id: number) => {
        eventCallbacks.get(eventName)?.delete(id);
      },
    },
  };
  if (options?.android) {
    mockWindow.__FGAA_ANDROID__ = true;
  }

  (globalThis as { window?: unknown }).window = mockWindow;
  useHostReadinessStore.getState().resetForTests({ pathsReady: true });
  useChaldeaDataStore.getState().resetForTests();
  useAutomationComponentStore.getState().resetForTests();

  const env: MockTauriEnv = {
    emit: (eventName: string, payload: unknown) => {
      const ids = eventCallbacks.get(eventName);
      if (!ids) return;
      for (const id of ids) {
        callbacks.get(id)?.({ event: eventName, id, payload });
      }
    },
  };

  return run(env).finally(() => {
    useChaldeaDataStore.getState().resetForTests();
    useAutomationComponentStore.getState().resetForTests();
    useHostReadinessStore.getState().resetForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
}

test('skipBootDownload dismisses boot gate without cancelling Chaldea sync and auto-loads index when done', async () => {
  let resolveSync: ((status: ChaldeaDataStatus) => void) | null = null;
  let cancelCalled = 0;

  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'chaldea_data_status') return makeChaldeaStatus({ phase: 'missing' });
      if (cmd === 'chaldea_sync_data') {
        return new Promise<ChaldeaDataStatus>((resolve) => {
          resolveSync = resolve;
        });
      }
      if (cmd === 'chaldea_cancel_sync') {
        cancelCalled += 1;
        return null;
      }
      if (cmd === 'chaldea_get_wiki_index') {
        return makeWikiIndex(20261221);
      }
      return undefined;
    },
    async () => {
      const bootPromise = useChaldeaDataStore.getState().initAtAppBoot();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(useChaldeaDataStore.getState().bootGateActive, true);

      // Skipping the boot gate enters the main UI while letting the ~5 MB download finish cleanly.
      useChaldeaDataStore.getState().skipBootDownload();
      assert.equal(useChaldeaDataStore.getState().bootGateActive, false);
      assert.equal(useChaldeaDataStore.getState().bootSkipped, true);
      assert.equal(cancelCalled, 0, 'skipBootDownload must NOT call chaldea_cancel_sync by default');

      resolveSync?.(
        makeChaldeaStatus({
          phase: 'ready',
          ready: true,
          hasCache: true,
          dataVersion: 20261221,
          progress: 1,
          servantCount: 1,
        }),
      );
      await bootPromise;

      const st = useChaldeaDataStore.getState();
      assert.equal(st.status.ready, true);
      assert.equal(st.status.error, null);
      assert.equal(st.wikiIndex?.servants.length, 1);
      assert.equal(st.bootGateActive, false);
    },
  );
});

test('explicit cancelSync cancels active sync and retry clears error cleanly', async () => {
  let rejectSync: ((err: Error) => void) | null = null;
  let cancelCalled = 0;
  let syncCalls = 0;

  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'chaldea_data_status') return makeChaldeaStatus({ phase: 'missing' });
      if (cmd === 'chaldea_sync_data') {
        syncCalls += 1;
        if (syncCalls === 1) {
          return new Promise<ChaldeaDataStatus>((_resolve, reject) => {
            rejectSync = reject;
          });
        }
        return makeChaldeaStatus({
          phase: 'ready',
          ready: true,
          hasCache: true,
          dataVersion: 20261222,
          progress: 1,
          servantCount: 1,
        });
      }
      if (cmd === 'chaldea_cancel_sync') {
        cancelCalled += 1;
        rejectSync?.(new Error('下载已取消'));
        return null;
      }
      if (cmd === 'chaldea_get_wiki_index') return makeWikiIndex(20261222);
      return undefined;
    },
    async () => {
      const bootPromise = useChaldeaDataStore.getState().initAtAppBoot();
      await new Promise((r) => setTimeout(r, 20));

      await useChaldeaDataStore.getState().cancelSync();
      await bootPromise;
      assert.equal(cancelCalled, 1);
      assert.equal(useChaldeaDataStore.getState().status.phase, 'error');
      assert.equal(useChaldeaDataStore.getState().status.error, '下载已取消');

      // User retries after explicit cancel: error must clear and index must populate.
      await useChaldeaDataStore.getState().syncData({ force: false, mirrorCn: true });
      const st = useChaldeaDataStore.getState();
      assert.equal(st.status.ready, true);
      assert.equal(st.status.error, null);
      assert.equal(st.wikiIndex?.dataVersion, 20261222);
      assert.equal(st.bootGateActive, false);
    },
  );
});

test('mirror switch supersedes in-flight sync without calling chaldea_cancel_sync or leaking stale errors', async () => {
  let rejectFirst: ((err: Error) => void) | null = null;
  let resolveSecond: ((status: ChaldeaDataStatus) => void) | null = null;
  let cancelCalled = 0;
  const syncArgs: Array<Record<string, unknown> | undefined> = [];

  await withMockTauriEnv(
    (cmd, args) => {
      if (cmd === 'chaldea_data_status') return makeChaldeaStatus({ phase: 'missing', mirrorCn: true });
      if (cmd === 'chaldea_sync_data') {
        syncArgs.push(args);
        if (syncArgs.length === 1) {
          return new Promise<ChaldeaDataStatus>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return new Promise<ChaldeaDataStatus>((resolve) => {
          resolveSecond = resolve;
        });
      }
      if (cmd === 'chaldea_cancel_sync') {
        cancelCalled += 1;
        return null;
      }
      if (cmd === 'chaldea_get_wiki_index') return makeWikiIndex(20261223);
      return undefined;
    },
    async () => {
      const firstPromise = useChaldeaDataStore.getState().initAtAppBoot();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(syncArgs.length, 1);
      assert.equal(syncArgs[0]?.mirrorCn, true);

      // Switch directly to international mirror without client-side cancel+sleep race.
      const secondPromise = useChaldeaDataStore
        .getState()
        .syncData({ force: false, mirrorCn: false });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(cancelCalled, 0);
      assert.equal(syncArgs.length, 2);
      assert.equal(syncArgs[1]?.mirrorCn, false);

      // Even if the superseded first call rejects late with "下载已取消", it must be ignored.
      rejectFirst?.(new Error('下载已取消'));
      await firstPromise;
      assert.equal(useChaldeaDataStore.getState().status.error, null);
      assert.equal(useChaldeaDataStore.getState().status.mirrorCn, false);

      resolveSecond?.(
        makeChaldeaStatus({
          phase: 'ready',
          ready: true,
          hasCache: true,
          mirrorCn: false,
          atlasMirrorCn: false,
          dataVersion: 20261223,
          progress: 1,
          servantCount: 1,
        }),
      );
      await secondPromise;

      const st = useChaldeaDataStore.getState();
      assert.equal(st.status.ready, true);
      assert.equal(st.status.mirrorCn, false);
      assert.equal(st.status.error, null);
      assert.equal(st.wikiIndex?.dataVersion, 20261223);
      assert.equal(st.bootGateActive, false);
    },
  );
});

test('Android cold-start pre-pathsReady failure defers cleanly and recovers when pathsReady flips true', async () => {
  let pathsInitialized = false;
  let syncCalls = 0;

  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'chaldea_data_status') {
        if (!pathsInitialized) {
          throw new Error('Mobile paths not initialized');
        }
        return makeChaldeaStatus({ phase: 'missing' });
      }
      if (cmd === 'chaldea_sync_data') {
        syncCalls += 1;
        return makeChaldeaStatus({
          phase: 'ready',
          ready: true,
          hasCache: true,
          dataVersion: 20261224,
          progress: 1,
          servantCount: 1,
        });
      }
      if (cmd === 'chaldea_get_wiki_index') return makeWikiIndex(20261224);
      return undefined;
    },
    async () => {
      useHostReadinessStore.getState().resetForTests({ pathsReady: false });

      // Early boot call before Android init_mobile_paths finishes must NOT stick in error state.
      await useChaldeaDataStore.getState().initAtAppBoot();
      assert.equal(useChaldeaDataStore.getState().bootStarted, false);
      assert.equal(useChaldeaDataStore.getState().status.phase, 'checking');
      assert.equal(useChaldeaDataStore.getState().status.error, null);
      assert.equal(syncCalls, 0);

      // Once ProductShell observes pathsReady=true, calling initAtAppBoot succeeds cleanly.
      pathsInitialized = true;
      useHostReadinessStore.getState().applySnapshot({
        generation: 1,
        ipcReady: true,
        pathsReady: true,
        configReady: true,
        maaState: 'missing',
      });
      await useChaldeaDataStore.getState().initAtAppBoot();

      const st = useChaldeaDataStore.getState();
      assert.equal(syncCalls, 1);
      assert.equal(st.status.ready, true);
      assert.equal(st.status.error, null);
      assert.equal(st.wikiIndex?.dataVersion, 20261224);
      assert.equal(st.bootGateActive, false);
    },
    { android: true },
  );
});

test('concurrent initAtAppBoot calls deduplicate and skipping automation never cancels Chaldea download', async () => {
  let chaldeaSyncCalls = 0;
  let chaldeaCancelCalls = 0;
  let autoCancelCalls = 0;
  let resolveChaldeaSync: ((s: ChaldeaDataStatus) => void) | null = null;
  let resolveAutoInstall: ((r: ComponentActionResult) => void) | null = null;

  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'chaldea_data_status') return makeChaldeaStatus({ phase: 'missing' });
      if (cmd === 'chaldea_sync_data') {
        chaldeaSyncCalls += 1;
        return new Promise<ChaldeaDataStatus>((resolve) => {
          resolveChaldeaSync = resolve;
        });
      }
      if (cmd === 'chaldea_cancel_sync') {
        chaldeaCancelCalls += 1;
        return null;
      }
      if (cmd === 'chaldea_get_wiki_index') return makeWikiIndex(20261225);
      if (cmd === 'automation_component_status') return makeAutoStatus({ state: 'missing' });
      if (cmd === 'automation_component_install') {
        return new Promise<ComponentActionResult>((resolve) => {
          resolveAutoInstall = resolve;
        });
      }
      if (cmd === 'automation_component_cancel') {
        autoCancelCalls += 1;
        return true;
      }
      return undefined;
    },
    async () => {
      // Simulate main.tsx + ProductShell StrictMode invoking initAtAppBoot concurrently.
      const p1 = useChaldeaDataStore.getState().initAtAppBoot();
      const p2 = useChaldeaDataStore.getState().initAtAppBoot();
      const autoBoot = useAutomationComponentStore.getState().initAtAppBoot();
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(chaldeaSyncCalls, 1, 'duplicate initAtAppBoot must not start duplicate syncs');

      // Skipping automation component must ONLY cancel automation, never Chaldea.
      useAutomationComponentStore.getState().skipBootDownload();
      assert.equal(autoCancelCalls, 1);
      assert.equal(chaldeaCancelCalls, 0);
      assert.equal(useAutomationComponentStore.getState().bootGateActive, false);
      assert.equal(useChaldeaDataStore.getState().bootGateActive, true);
      assert.equal(
        resolveUnifiedBootGate({
          chaldeaGateActive: useChaldeaDataStore.getState().bootGateActive,
          automationGateActive: useAutomationComponentStore.getState().bootGateActive,
        }),
        true,
      );

      resolveAutoInstall?.({
        ok: false,
        requiresRestart: false,
        message: '已取消下载',
        status: makeAutoStatus({ state: 'missing' }),
      });
      await autoBoot;

      // Chaldea finishes cleanly and dismisses the unified boot gate.
      resolveChaldeaSync?.(
        makeChaldeaStatus({
          phase: 'ready',
          ready: true,
          hasCache: true,
          dataVersion: 20261225,
          progress: 1,
          servantCount: 1,
        }),
      );
      await Promise.all([p1, p2]);

      assert.equal(chaldeaCancelCalls, 0);
      assert.equal(useChaldeaDataStore.getState().status.error, null);
      assert.equal(useChaldeaDataStore.getState().wikiIndex?.dataVersion, 20261225);
      assert.equal(
        resolveUnifiedBootGate({
          chaldeaGateActive: useChaldeaDataStore.getState().bootGateActive,
          automationGateActive: useAutomationComponentStore.getState().bootGateActive,
        }),
        false,
      );
    },
    { android: true },
  );
});

test('status listener retries after early IPC failure and auto-loads wikiIndex on ready event', async () => {
  let listenAttempts = 0;

  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'plugin:event|listen') {
        listenAttempts += 1;
        if (listenAttempts === 1) {
          throw new Error('IPC not ready yet');
        }
        return undefined;
      }
      if (cmd === 'chaldea_data_status') return makeChaldeaStatus({ phase: 'missing' });
      if (cmd === 'chaldea_sync_data') {
        // Simulate an already-in-flight download snapshot returning before ready event fires.
        return makeChaldeaStatus({ phase: 'downloading', ready: false, progress: 0.4 });
      }
      if (cmd === 'chaldea_get_wiki_index') return makeWikiIndex(20261226);
      return undefined;
    },
    async (env) => {
      await useChaldeaDataStore.getState().initAtAppBoot();
      // First listen failed during initAtAppBoot, second attempt inside syncData succeeded!
      assert.ok(listenAttempts >= 2, `expected listener retry, got ${listenAttempts} attempts`);
      assert.equal(useChaldeaDataStore.getState().wikiIndex, null);

      // Background Rust download finishes and emits ready status event.
      env.emit(
        CHALDEA_DATA_STATUS_EVENT,
        makeChaldeaStatus({
          phase: 'ready',
          ready: true,
          hasCache: true,
          dataVersion: 20261226,
          progress: 1,
          servantCount: 1,
        }),
      );
      await new Promise((r) => setTimeout(r, 25));

      const st = useChaldeaDataStore.getState();
      assert.equal(st.bootGateActive, false);
      assert.equal(st.status.ready, true);
      assert.equal(st.wikiIndex?.dataVersion, 20261226);
    },
  );
});
