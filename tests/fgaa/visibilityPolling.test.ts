import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {
  isHostWindowHidden,
  isPageVisible,
  setHostWindowHidden,
  startVisibilityAwarePolling,
  type VisibilityDocumentLike,
  type VisibilityWindowLike,
} from '../../src/utils/visibilityPolling.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');

function createFakeDom(initial: { visibilityState?: string; hidden?: boolean } = {}) {
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  let nextTimerId = 1;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const timeouts = new Map<number, { fn: () => void; ms: number }>();

  const doc: VisibilityDocumentLike & {
    visibilityState: string;
    hidden: boolean;
    dispatch: (type: string) => void;
    listenerCount: (type: string) => number;
  } = {
    visibilityState: initial.visibilityState ?? 'visible',
    hidden: initial.hidden ?? initial.visibilityState === 'hidden',
    addEventListener(type, listener) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      docListeners.get(type)?.delete(listener);
    },
    dispatch(type) {
      for (const listener of [...(docListeners.get(type) ?? [])]) {
        listener();
      }
    },
    listenerCount(type) {
      return docListeners.get(type)?.size ?? 0;
    },
  };

  const win: VisibilityWindowLike & {
    setTimeout: (fn: () => void, ms: number) => number;
    clearTimeout: (id: number) => void;
    dispatch: (type: string) => void;
    listenerCount: (type: string) => number;
  } = {
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    addEventListener(type, listener) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      winListeners.get(type)?.delete(listener);
    },
    dispatch(type) {
      for (const listener of [...(winListeners.get(type) ?? [])]) {
        listener();
      }
    },
    listenerCount(type) {
      return winListeners.get(type)?.size ?? 0;
    },
  };

  const setVisibility = (state: 'visible' | 'hidden', dispatchEvent = true) => {
    doc.visibilityState = state;
    doc.hidden = state !== 'visible';
    if (dispatchEvent) {
      doc.dispatch('visibilitychange');
    }
  };

  const tickIntervals = () => {
    for (const entry of [...intervals.values()]) {
      entry.fn();
    }
  };

  return {
    doc,
    win,
    intervals,
    timeouts,
    setVisibility,
    tickIntervals,
  };
}

function createReactEffectHarness() {
  const cleanups: Array<() => void> = [];
  const reactStub = {
    useState<T>(initial: T | (() => T)) {
      const value = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [value, () => {}] as const;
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
    useEffect(effect: () => void | (() => void)) {
      const cleanup = effect();
      if (typeof cleanup === 'function') {
        cleanups.push(cleanup);
      }
    },
  };
  return {
    reactStub,
    unmount() {
      for (const cleanup of cleanups.splice(0)) {
        cleanup();
      }
    },
  };
}

function loadComponentWithMocks(
  relativeSourcePath: string,
  dom: ReturnType<typeof createFakeDom>,
  extraModules: Record<string, unknown>,
) {
  const source = readFileSync(resolve(mxuRoot, relativeSourcePath), 'utf8').replace(
    /\bimport\.meta\.env\.DEV\b/g,
    'false',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });

  const harness = createReactEffectHarness();
  const exportsObj: Record<string, unknown> = {};
  const jsxFactory = () => null;
  const modules: Record<string, unknown> = {
    react: harness.reactStub,
    'react/jsx-runtime': { jsx: jsxFactory, jsxs: jsxFactory, Fragment: Symbol('Fragment') },
    'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
    '@/utils/visibilityPolling': {
      isPageVisible: () => isPageVisible(dom.doc),
      startVisibilityAwarePolling: (opts: Parameters<typeof startVisibilityAwarePolling>[0]) =>
        startVisibilityAwarePolling({ ...opts, doc: dom.doc, win: dom.win }),
    },
    ...extraModules,
  };

  runInNewContext(outputText, {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id: string) => {
      if (!(id in modules)) {
        throw new Error(`Unexpected module require in test: ${id}`);
      }
      return modules[id];
    },
    document: dom.doc,
    window: dom.win,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setInterval: dom.win.setInterval,
    clearInterval: dom.win.clearInterval,
    setTimeout: dom.win.setTimeout,
    clearTimeout: dom.win.clearTimeout,
    Promise,
    Date,
    Map,
    Set,
    Array,
    Object,
    Boolean,
    Number,
    String,
    Error,
    console,
  });

  return { exportsObj, unmount: harness.unmount };
}

test('isPageVisible checks both document.visibilityState and document.hidden', () => {
  assert.equal(isPageVisible(undefined), true);
  assert.equal(isPageVisible({ visibilityState: 'visible', hidden: false }), true);
  assert.equal(isPageVisible({ visibilityState: 'hidden', hidden: true }), false);
  assert.equal(isPageVisible({ visibilityState: 'hidden', hidden: false }), false);
  assert.equal(isPageVisible({ visibilityState: 'visible', hidden: true }), false);
  assert.equal(isPageVisible({ visibilityState: 'prerender', hidden: false }), false);
  assert.equal(isPageVisible({ hidden: true }), false);
  assert.equal(isPageVisible({ hidden: false }), true);
});

test('startVisibilityAwarePolling pauses intervals when hidden, never fires on visible->hidden, and immediately refreshes on hidden->visible', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  let pollCount = 0;
  let hiddenCount = 0;

  const stop = startVisibilityAwarePolling({
    intervalMs: 2000,
    onPoll: () => {
      pollCount += 1;
    },
    onHidden: () => {
      hiddenCount += 1;
    },
    doc: dom.doc,
    win: dom.win,
  });

  // Initial visible run + single 2000ms timer armed.
  assert.equal(pollCount, 1);
  assert.equal(dom.intervals.size, 1);
  assert.equal([...dom.intervals.values()][0].ms, 2000);

  // Tick while visible fires poll.
  dom.tickIntervals();
  assert.equal(pollCount, 2);

  // Transition visible -> hidden: clears timer, does NOT fire an extra poll.
  dom.setVisibility('hidden');
  assert.equal(pollCount, 2);
  assert.equal(hiddenCount, 1);
  assert.equal(dom.intervals.size, 0);

  // Interval ticks and focus events while hidden do NOT fire poll.
  dom.tickIntervals();
  dom.win.dispatch('focus');
  assert.equal(pollCount, 2);

  // Transition hidden -> visible: immediately triggers poll and re-arms timer.
  dom.setVisibility('visible');
  assert.equal(pollCount, 3);
  assert.equal(dom.intervals.size, 1);

  // Tick after returning to foreground fires poll normally.
  dom.tickIntervals();
  assert.equal(pollCount, 4);

  // Focus while visible refreshes immediately.
  dom.win.dispatch('focus');
  assert.equal(pollCount, 5);

  // Dispose cleans up timer and listeners idempotently.
  stop();
  stop();
  assert.equal(dom.intervals.size, 0);
  assert.equal(dom.doc.listenerCount('visibilitychange'), 0);
  assert.equal(dom.win.listenerCount('focus'), 0);

  dom.setVisibility('hidden');
  dom.setVisibility('visible');
  dom.win.dispatch('focus');
  assert.equal(pollCount, 5);
});

test('startVisibilityAwarePolling starting while hidden skips initial poll & interval until visible', () => {
  const dom = createFakeDom({ visibilityState: 'hidden', hidden: true });
  let pollCount = 0;

  const stop = startVisibilityAwarePolling({
    intervalMs: 2000,
    onPoll: () => {
      pollCount += 1;
    },
    doc: dom.doc,
    win: dom.win,
  });

  assert.equal(pollCount, 0);
  assert.equal(dom.intervals.size, 0);

  // Hidden tick & focus produce zero polls.
  dom.tickIntervals();
  dom.win.dispatch('focus');
  assert.equal(pollCount, 0);

  // Transition hidden -> visible fires immediate poll and starts interval.
  dom.setVisibility('visible');
  assert.equal(pollCount, 1);
  assert.equal(dom.intervals.size, 1);

  stop();
});

test('startVisibilityAwarePolling suppresses stale interval tick if visibility flips without event and supports synchronous self-dispose', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  let pollCount = 0;

  const stop = startVisibilityAwarePolling({
    intervalMs: 200,
    runImmediately: false,
    onPoll: () => {
      pollCount += 1;
    },
    doc: dom.doc,
    win: dom.win,
  });

  assert.equal(pollCount, 0);
  assert.equal(dom.intervals.size, 1);

  // Flip document.hidden without firing visibilitychange; tick must NOT invoke onPoll and must stop timer.
  dom.doc.hidden = true;
  dom.tickIntervals();
  assert.equal(pollCount, 0);
  assert.equal(dom.intervals.size, 0);

  // Returning to visible resumes cleanly.
  dom.setVisibility('visible');
  assert.equal(pollCount, 1);
  assert.equal(dom.intervals.size, 1);
  stop();

  // Synchronous self-dispose during onPoll (e.g. OnboardingOverlay closing poll) leaks zero timers.
  let selfPollCount = 0;
  let stopSelf: (() => void) | null = null;
  stopSelf = startVisibilityAwarePolling({
    intervalMs: 200,
    runImmediately: false,
    refreshOnFocus: false,
    onPoll: () => {
      selfPollCount += 1;
      stopSelf?.();
    },
    doc: dom.doc,
    win: dom.win,
  });
  dom.setVisibility('hidden');
  assert.equal(dom.intervals.size, 0);
  dom.setVisibility('visible');
  assert.equal(selfPollCount, 1);
  assert.equal(dom.intervals.size, 0);
});

test('AndroidCaptureSettings gates 2000ms IPC polling on visibility, skips visible->hidden, and immediately refreshes on hidden->visible', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  const ipcCalls: string[] = [];

  const { exportsObj, unmount } = loadComponentWithMocks(
    'src/fgaa/AndroidCaptureSettings.tsx',
    dom,
    {
      '@tauri-apps/api/core': {
        invoke: async (cmd: string) => {
          ipcCalls.push(cmd);
          return { active: false, requesting: false, width: 0, height: 0, error: '' };
        },
      },
      '@/components/settings/SettingsPrimitives': {
        settingsPrimaryButtonClass: '',
        settingsSecondaryButtonClass: '',
        SettingsSectionBlock: () => null,
      },
    },
  );

  (exportsObj.AndroidCaptureSettings as () => unknown)();
  assert.deepEqual(ipcCalls, ['fgaa_android_capture_status']);
  assert.equal(dom.intervals.size, 1);

  dom.tickIntervals();
  assert.equal(ipcCalls.length, 2);

  // visible -> hidden: no extra IPC, interval cleared.
  dom.setVisibility('hidden');
  assert.equal(ipcCalls.length, 2);
  assert.equal(dom.intervals.size, 0);

  dom.tickIntervals();
  dom.win.dispatch('focus');
  assert.equal(ipcCalls.length, 2);

  // hidden -> visible: immediate IPC refresh + interval resumed.
  dom.setVisibility('visible');
  assert.equal(ipcCalls.length, 3);
  assert.equal(dom.intervals.size, 1);

  unmount();
  assert.equal(dom.intervals.size, 0);
  dom.setVisibility('hidden');
  dom.setVisibility('visible');
  assert.equal(ipcCalls.length, 3);
});

test('AndroidPrivilegeSettings gates 2000ms IPC polling on visibility, skips visible->hidden, and immediately refreshes on hidden->visible', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  const ipcCalls: string[] = [];

  const { exportsObj, unmount } = loadComponentWithMocks(
    'src/fgaa/AndroidPrivilegeSettings.tsx',
    dom,
    {
      '@tauri-apps/api/core': {
        invoke: async (cmd: string) => {
          ipcCalls.push(cmd);
          return {
            available: true,
            supported: true,
            granted: true,
            requesting: false,
            canRequest: false,
            uid: 2000,
            outcome: 'granted',
          };
        },
      },
      '@/components/settings/SettingsPrimitives': {
        settingsPrimaryButtonClass: '',
        SettingsSectionBlock: () => null,
      },
    },
  );

  (exportsObj.AndroidPrivilegeSettings as (props: { compact?: boolean }) => unknown)({});
  assert.deepEqual(ipcCalls, ['fgaa_android_shizuku_status']);
  assert.equal(dom.intervals.size, 1);

  dom.tickIntervals();
  assert.equal(ipcCalls.length, 2);

  // visible -> hidden: no extra IPC, interval paused.
  dom.setVisibility('hidden');
  assert.equal(ipcCalls.length, 2);
  assert.equal(dom.intervals.size, 0);

  dom.tickIntervals();
  dom.win.dispatch('focus');
  assert.equal(ipcCalls.length, 2);

  // hidden -> visible: immediate IPC refresh + interval resumed.
  dom.setVisibility('visible');
  assert.equal(ipcCalls.length, 3);
  assert.equal(dom.intervals.size, 1);

  unmount();
  assert.equal(dom.intervals.size, 0);
});

test('AndroidNativeConnection gates 2000ms status polling on visibility, skips visible->hidden, and immediately refreshes on hidden->visible', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  const ipcCalls: string[] = [];
  const noop = () => {};

  const appState = {
    setInstanceConnectionStatus: noop,
    registerCtrlIdName: noop,
    setScreenshotPanelExpanded: noop,
    setInstanceResourceLoaded: noop,
    instances: [],
    selectedResource: {},
    selectedController: {},
    instanceResourceLoaded: {},
    projectInterface: null,
    basePath: '',
  };
  const useAppStore = Object.assign(
    (selector: (s: typeof appState) => unknown) => selector(appState),
    { getState: () => appState },
  );
  const androidServerState = {
    installedGames: [],
    packageName: '',
    refreshInstalledGames: async () => {},
  };
  const useAndroidServerStore = Object.assign(
    (selector: (s: typeof androidServerState) => unknown) => selector(androidServerState),
    { getState: () => androidServerState },
  );
  const useAndroidConnectionStore = {
    getState: () => ({ ownerId: null }),
    setState: noop,
  };

  const { exportsObj, unmount } = loadComponentWithMocks(
    'src/components/connection/AndroidNativeConnection.tsx',
    dom,
    {
      '@tauri-apps/api/core': {
        invoke: async (cmd: string) => {
          ipcCalls.push(cmd);
          if (cmd === 'fgaa_android_capture_status') {
            return { active: false, requesting: false, session: -1, width: 0, height: 0 };
          }
          if (cmd === 'fgaa_android_input_status') {
            return { enabled: false };
          }
          return {
            active: false,
            requesting: false,
            draining: false,
            session: -1,
            display_id: -1,
            width: 0,
            height: 0,
            error: '',
          };
        },
      },
      clsx: {
        __esModule: true,
        default: (...args: unknown[]) => args.filter(Boolean).join(' '),
      },
      'lucide-react': {
        AlertCircle: () => null,
        ChevronRight: () => null,
        Smartphone: () => null,
        Tv: () => null,
      },
      '@/services/maaService': {
        maaService: {
          getConnectionStatus: async () => {
            ipcCalls.push('maa_get_connection_status');
            return 'Disconnected';
          },
          isResourceLoaded: async () => false,
          loadResource: async () => [],
          getVersion: async () => '1.0.0',
          init: async () => {},
          createInstance: async () => {},
          connectController: async () => 1,
        },
      },
      '@/stores/appStore': { useAppStore },
      '@/stores/androidServerStore': { useAndroidServerStore },
      './callbackCache': {
        startGlobalCallbackListener: async () => {},
        waitForCtrlResult: async () => 'succeeded',
        waitForResResult: async () => 'succeeded',
      },
      '@/utils/resourcePath': { computeResourcePaths: () => [] },
      '@/fgaa/useOverlayPresets': { flushOverlayPresetsSync: async () => {} },
      '@/fgaa/androidConnection': {
        INITIAL_ANDROID_CONNECTION_MEMORY: {
          backend: 'NONE',
          session: -1,
          settlingSinceMs: null,
          attemptedRebindKey: null,
        },
        VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY: 'fgaa-android-display-mode',
        androidControllerConfig: async () => ({ type: 'AndroidNative', capture_session: 0 }),
        chooseDefaultLocalBackend: () => 'shizuku',
        classifyAndroidConnectionError: () => null,
        getLocalShizukuStatus: async () => {
          ipcCalls.push('fgaa_android_local_shizuku_status');
          return null;
        },
        getOverlayPermissionStatus: async () => {
          ipcCalls.push('fgaa_android_overlay_permission_status');
          return null;
        },
        getShizukuStatus: async () => {
          ipcCalls.push('fgaa_android_shizuku_status');
          return null;
        },
        grantOverlayViaShizuku: async () => ({ granted: false, fallbackRequired: true, error: '' }),
        isLocalAccessibilityReady: () => false,
        isLocalShizukuReady: () => false,
        isVirtualCaptureReady: () => false,
        openOverlaySettings: async () => ({ opened: false, granted: false }),
        openShizukuApp: async () => ({ opened: false, installed: false }),
        orchestrateLocalAccessibilityConnect: async () => ({ openedSettings: false }),
        orchestrateLocalShizukuConnect: async () => ({}),
        orchestrateVirtualShizukuConnect: async () => {},
        prewarmAndroidInstanceResource: async () => false,
        reconcileAndroidConnectionPoll: () => ({
          kind: 'disconnected',
          nextMemory: {
            backend: 'NONE',
            session: -1,
            settlingSinceMs: null,
            attemptedRebindKey: null,
          },
        }),
        requestShizukuPermission: async () => ({
          available: false,
          supported: false,
          granted: false,
          requesting: false,
          canRequest: false,
        }),
        resolveActiveAndroidBackend: () => 'NONE',
        resolveVirtualDisplayResolution: (saved: string | null | undefined) => saved || '1280x720',
        stopLocalShizuku: async () => ({}),
        useAndroidConnectionStore,
      },
      './AndroidConnectionModal': { AndroidConnectionModal: () => null },
      '@/fgaa/AndroidServerBar': { AndroidServerBar: () => null },
    },
  );

  (exportsObj.AndroidNativeConnection as (props: { instanceId: string; running: boolean }) => unknown)({
    instanceId: 'default',
    running: false,
  });

  // Initial mount while visible triggers one batch of 7 status calls and arms one 2000ms timer.
  const callsPerRefresh = ipcCalls.length;
  assert.equal(callsPerRefresh, 7);
  assert.equal(dom.intervals.size, 1);

  // Visible interval tick triggers second batch.
  dom.tickIntervals();
  assert.equal(ipcCalls.length, callsPerRefresh * 2);

  // Transition visible -> hidden: ZERO extra IPC calls and interval paused.
  dom.setVisibility('hidden');
  assert.equal(ipcCalls.length, callsPerRefresh * 2);
  assert.equal(dom.intervals.size, 0);

  // Ticks and focus while hidden trigger ZERO IPC calls.
  dom.tickIntervals();
  dom.win.dispatch('focus');
  assert.equal(ipcCalls.length, callsPerRefresh * 2);

  // Transition hidden -> visible: immediate IPC refresh batch + interval resumed.
  dom.setVisibility('visible');
  assert.equal(ipcCalls.length, callsPerRefresh * 3);
  assert.equal(dom.intervals.size, 1);

  unmount();
  assert.equal(dom.intervals.size, 0);
});

test('AndroidRuntimeStatusPanel pauses 3000ms polling when hidden and immediately refreshes on foreground return', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  let diagCalls = 0;

  const appState = { activeInstanceId: 'default' };
  const runtimeState = { instances: {} };
  const connectionState = { ownerId: null };
  const { exportsObj, unmount } = loadComponentWithMocks(
    'src/fgaa/AndroidRuntimeStatusPanel.tsx',
    dom,
    {
      '@tauri-apps/api/core': {
        invoke: async () => null,
      },
      'lucide-react': {
        FolderOpen: () => null,
        Smartphone: () => null,
        ShieldAlert: () => null,
      },
      '@/components/ConfirmDialog': { ConfirmDialog: () => null },
      '@/components/settings/SettingsPrimitives': {
        SettingsCollapsibleCard: () => null,
        SettingsSectionBlock: () => null,
        SettingsSwitchRow: () => null,
        settingsInputClass: '',
        settingsPrimaryButtonClass: '',
        settingsSecondaryButtonClass: '',
      },
      '@/stores/appStore': {
        useAppStore: (selector: (s: typeof appState) => unknown) => selector(appState),
      },
      '@/stores/fgaaRuntimeStore': {
        useFgaaRuntimeStore: (selector: (s: typeof runtimeState) => unknown) =>
          selector(runtimeState),
      },
      '@/fgaa/androidConnection': {
        useAndroidConnectionStore: (selector: (s: typeof connectionState) => unknown) =>
          selector(connectionState),
      },
      '@/fgaa/shellNavigationStore': {
        useShellNavigationStore: {
          getState: () => ({ setPage: () => {} }),
        },
      },
      '@/utils/paths': {
        isTauri: () => false,
      },
      './androidRuntimeBridge': {
        checkAutomationResourceUpdate: async () => ({ status: 'up_to_date', showBanner: false }),
        exportAndroidDiagnostics: async () => ({ kind: 'unavailable' }),
        fetchAndroidComponentVersions: async () => null,
        fetchScreensaverStatus: async () => null,
        fetchVirtualCaptureDiagnostics: async () => {
          diagCalls += 1;
          return null;
        },
        fetchWebViewReclaimStatus: async () => null,
        repairAutomationResources: async () => ({ ok: true }),
        rollbackAutomationResources: async () => ({ ok: true }),
        setWebViewReclaimEnabled: async () => null,
        startScreensaver: async () => null,
        stopScreensaver: async () => null,
      },
      './androidRuntimeDiagnostics': {
        captureHealthStates: [
          'HEALTHY_ACTIVE',
          'STATIC_SCREEN_VALID',
          'WAITING_FIRST_FRAME',
          'STALE_NO_FRAMES',
          'PERMISSION_DISCONNECTED',
          'GAME_EXITED',
          'DISCONNECTED',
        ],
        evaluateResourceRepairUiState: () => ({
          canRepair: true,
          canRollback: true,
          blockReason: null,
        }),
        formatFrameAgeMs: () => null,
      },
    },
  );

  (exportsObj.AndroidRuntimeStatusPanel as (props: { mode?: 'all' }) => unknown)({});
  assert.equal(diagCalls, 1);
  assert.equal(dom.intervals.size, 1);
  assert.equal([...dom.intervals.values()][0].ms, 3000);

  // Transition visible -> hidden: no extra call, timer stopped.
  dom.setVisibility('hidden');
  assert.equal(diagCalls, 1);
  assert.equal(dom.intervals.size, 0);

  // Transition hidden -> visible: immediate foreground refresh + timer resumed.
  dom.setVisibility('visible');
  assert.equal(diagCalls, 2);
  assert.equal(dom.intervals.size, 1);

  unmount();
  assert.equal(dom.intervals.size, 0);
});

test('OnboardingOverlay pauses 200ms modal polling while hidden and immediately rechecks on foreground return', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  let modalOpen = true;
  let queryCalls = 0;

  const docWithQuery = Object.assign(dom.doc, {
    querySelectorAll() {
      queryCalls += 1;
      if (!modalOpen) return [];
      return [
        {
          hasAttribute: () => false,
          getAttribute: () => null,
          matches: () => false,
          closest: () => null,
          getClientRects: () => [{ width: 320, height: 240 }],
        },
      ];
    },
    getElementById() {
      return null;
    },
  });
  void docWithQuery;

  const { exportsObj, unmount } = loadComponentWithMocks(
    'src/components/OnboardingOverlay.tsx',
    dom,
    {
      '@/stores/appStore': {
        useAppStore: () => ({
          onboardingCompleted: false,
          setOnboardingCompleted: () => {},
          setShowAddTaskPanel: () => {},
          projectInterface: null,
        }),
      },
      '@/utils/logger': {
        loggers: { app: { warn() {} } },
      },
      '@/services/updateService': {
        isDebugVersion: () => false,
      },
    },
  );

  (exportsObj.OnboardingOverlay as () => unknown)();

  // Initial 600ms timeout is armed; no modal polling yet.
  assert.equal(dom.timeouts.size, 1);
  assert.equal(dom.intervals.size, 0);

  // Fire initial 600ms delay while modal is open -> queries DOM once and starts 200ms poller.
  for (const [id, entry] of [...dom.timeouts.entries()]) {
    dom.timeouts.delete(id);
    entry.fn();
  }
  assert.equal(queryCalls, 1);
  assert.equal(dom.intervals.size, 1);
  assert.equal([...dom.intervals.values()][0].ms, 200);

  // Visible tick queries modal status.
  dom.tickIntervals();
  assert.equal(queryCalls, 2);

  // Transition visible -> hidden: stops 200ms poller and does NOT query DOM on hide.
  dom.setVisibility('hidden');
  assert.equal(dom.intervals.size, 0);
  assert.equal(queryCalls, 2);

  dom.tickIntervals();
  assert.equal(queryCalls, 2);

  // Modal closes while hidden, then user returns to foreground: immediately checks modal,
  // stops poller with zero leaked intervals, and schedules 300ms startTour timeout.
  modalOpen = false;
  dom.setVisibility('visible');
  assert.equal(queryCalls, 3);
  assert.equal(dom.intervals.size, 0);
  assert.equal(dom.timeouts.size, 1);
  assert.equal([...dom.timeouts.values()][0].ms, 300);

  unmount();
  assert.equal(dom.intervals.size, 0);
  assert.equal(dom.timeouts.size, 0);
});

test('all audited UI polling components use startVisibilityAwarePolling with no ungated setInterval or raw visibilitychange->refresh', () => {
  const gatedFiles = [
    'src/components/connection/AndroidNativeConnection.tsx',
    'src/fgaa/AndroidCaptureSettings.tsx',
    'src/fgaa/AndroidPrivilegeSettings.tsx',
    'src/fgaa/AndroidRuntimeStatusPanel.tsx',
    'src/fgaa/agentConsole/AgentConsoleSettingsPage.tsx',
    'src/components/OnboardingOverlay.tsx',
  ];

  for (const rel of gatedFiles) {
    const src = readFileSync(resolve(mxuRoot, rel), 'utf8');
    assert.match(
      src,
      /startVisibilityAwarePolling\(/,
      `${rel} must delegate background polling to startVisibilityAwarePolling`,
    );
    assert.equal(
      /\bsetInterval\s*\(/.test(src),
      false,
      `${rel} must not keep an ungated raw setInterval`,
    );
    assert.equal(
      /addEventListener\(\s*['"]visibilitychange['"]\s*,\s*(?:refresh|onRefresh)\s*\)/.test(src),
      false,
      `${rel} must not bind raw refresh directly to visibilitychange`,
    );
  }
});

test('setHostWindowHidden pauses and resumes global visibility polling even when document.visibilityState stays visible (Windows WebView2 tray)', () => {
  const dom = createFakeDom({ visibilityState: 'visible', hidden: false });
  let pollCount = 0;
  let hiddenCount = 0;

  try {
    assert.equal(isHostWindowHidden(), false);
    assert.equal(isPageVisible(undefined), true);

    const stop = startVisibilityAwarePolling({
      intervalMs: 2000,
      onPoll: () => {
        pollCount += 1;
      },
      onHidden: () => {
        hiddenCount += 1;
      },
      win: dom.win,
    });

    assert.equal(pollCount, 1);
    assert.equal(dom.intervals.size, 1);

    // Host hides window to tray while Chromium document.visibilityState remains visible.
    setHostWindowHidden(true);
    assert.equal(isHostWindowHidden(), true);
    assert.equal(isPageVisible(undefined), false);
    assert.equal(hiddenCount, 1);
    assert.equal(dom.intervals.size, 0);

    dom.tickIntervals();
    dom.win.dispatch('focus');
    assert.equal(pollCount, 1);

    // Host restores window from tray -> immediately refreshes and resumes interval.
    setHostWindowHidden(false);
    assert.equal(isHostWindowHidden(), false);
    assert.equal(isPageVisible(undefined), true);
    assert.equal(pollCount, 2);
    assert.equal(dom.intervals.size, 1);

    stop();
  } finally {
    setHostWindowHidden(false);
  }
});
