import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AI_PROVIDER_PRESETS,
  MODELS_DEV_CATALOG,
  applyRuntimeModelsDevCatalog,
  getAiProviderPresets,
  getModelsDevCatalog,
  getProviderPreset,
  hydrateModelsDevCatalogFromHost,
  inferProviderPreset,
  lookupModelMetadata,
  resetRuntimeModelsDevCatalogForTests,
  subscribeModelsDevCatalog,
  type AiModelsDevCatalog,
} from '../src/fgaa/ai/modelCatalog';
import {
  isLocalizationStartupSyncManagedExternally,
  resetLocalizationSyncSchedulersForTests,
  scheduleStartupLocalizationSync,
} from '../src/fgaa/chaldea/localization/wikiLocBridge';
import {
  DEFAULT_ACCELERATOR_CONFIG,
  isAutomationComponentReadyForBoot,
  useAutomationComponentStore,
  type AutomationComponentProgress,
  type AutomationComponentStatus,
  type ComponentActionResult,
} from '../src/fgaa/automationComponent';
import {
  CHALDEA_DATA_STATUS_EVENT,
  useChaldeaDataStore,
  type ChaldeaDataStatus,
  type WikiIndexPayload,
} from '../src/fgaa/chaldea/chaldeaDataStore';
import { useHostReadinessStore } from '../src/fgaa/hostReadinessStore';
import {
  summarizeBackgroundUpdates,
  useBackgroundUpdateStore,
} from '../src/fgaa/updates/backgroundUpdateStore';
import {
  detectNavigatorNetworkMetering,
  detectNetworkMetering,
} from '../src/fgaa/updates/networkStatus';
import { createDefaultBackgroundUpdateProviders } from '../src/fgaa/updates/providers';
import {
  BACKGROUND_UPDATE_PROVIDER_IDS,
  type BackgroundUpdateProvider,
  type NetworkMeteringInfo,
} from '../src/fgaa/updates/types';

const WIFI_NETWORK: NetworkMeteringInfo = {
  online: true,
  metered: false,
  transport: 'wifi',
  source: 'android_native',
};

const DESKTOP_NETWORK: NetworkMeteringInfo = {
  online: true,
  metered: false,
  transport: 'desktop',
  source: 'desktop',
};

const CELLULAR_NETWORK: NetworkMeteringInfo = {
  online: true,
  metered: true,
  transport: 'cellular',
  source: 'android_native',
};

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('PC/Wi-Fi unmetered mode auto-downloads safe updates with live progress and dismisses cleanly', async () => {
  const store = useBackgroundUpdateStore.getState();
  store.resetForTests();

  try {
    // Initially hidden when all providers are idle.
    const initialSummary = summarizeBackgroundUpdates(useBackgroundUpdateStore.getState().items);
    assert.equal(initialSummary.visible, false);
    assert.equal(initialSummary.totalBadgeCount, 0);

    const gate = makeDeferred<void>();
    let applyCalls = 0;

    const providers: BackgroundUpdateProvider[] = [
      {
        id: 'models_dev',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          return {
            hasUpdate: true,
            currentVersion: '2026-12-01',
            availableVersion: '2026-12-22',
            estimatedBytes: 120_000,
          };
        },
        async apply(onProgress) {
          applyCalls += 1;
          onProgress({ progress: 42, detail: 'downloading catalog' });
          await gate.promise;
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: '2026-12-22', summary: '19 / 180' };
        },
      },
      {
        id: 'wiki_localization',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          return { hasUpdate: false, currentVersion: 'v1.0.0' };
        },
        async apply() {
          return { updated: false };
        },
      },
    ];

    const runPromise = useBackgroundUpdateStore.getState().checkAll({
      providers,
      detectNetwork: async () => WIFI_NETWORK,
    });

    // Wait one microtask tick so apply() reaches 42% and blocks on gate.
    await new Promise((r) => setTimeout(r, 15));

    const midState = useBackgroundUpdateStore.getState();
    assert.equal(applyCalls, 1);
    assert.equal(midState.items.models_dev.status, 'downloading');
    assert.equal(midState.items.models_dev.progress, 42);
    assert.equal(midState.items.models_dev.progressDetail, 'downloading catalog');
    assert.equal(midState.items.wiki_localization.status, 'up_to_date');

    const midSummary = summarizeBackgroundUpdates(midState.items);
    assert.equal(midSummary.visible, true);
    assert.equal(midSummary.downloadingCount, 1);
    assert.equal(midSummary.averageProgress, 42);

    gate.resolve();
    await runPromise;

    const doneState = useBackgroundUpdateStore.getState();
    assert.equal(doneState.items.models_dev.status, 'completed');
    assert.equal(doneState.items.models_dev.progress, 100);
    assert.equal(doneState.items.models_dev.currentVersion, '2026-12-22');
    assert.equal(doneState.items.models_dev.summary, '19 / 180');
    assert.equal(doneState.isCheckingAny, false);

    const doneSummary = summarizeBackgroundUpdates(doneState.items);
    assert.equal(doneSummary.visible, false);
    assert.equal(doneSummary.completedCount, 1);

    doneState.dismissCompleted();
    assert.equal(useBackgroundUpdateStore.getState().items.models_dev.status, 'up_to_date');
    assert.equal(summarizeBackgroundUpdates(useBackgroundUpdateStore.getState().items).completedCount, 0);
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
  }
});

test('Cellular/metered network gates updates into awaiting_confirm until user explicitly confirms', async () => {
  useBackgroundUpdateStore.getState().resetForTests();

  try {
    let modelsApplyCount = 0;
    let navApplyCount = 0;

    const providers: BackgroundUpdateProvider[] = [
      {
        id: 'models_dev',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          return { hasUpdate: true, availableVersion: '2026-12-22', estimatedBytes: 85_000 };
        },
        async apply(onProgress) {
          modelsApplyCount += 1;
          onProgress({ progress: 50 });
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: '2026-12-22' };
        },
      },
      {
        id: 'wiki_localization',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          return { hasUpdate: true, availableVersion: '2026.12.22', itemCount: 4 };
        },
        async apply(onProgress) {
          navApplyCount += 1;
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: '2026.12.22' };
        },
      },
    ];

    await useBackgroundUpdateStore.getState().checkAll({
      providers,
      detectNetwork: async () => CELLULAR_NETWORK,
    });

    const stateAfterCheck = useBackgroundUpdateStore.getState();
    assert.equal(modelsApplyCount, 0, 'must NOT auto-download models_dev on metered network');
    assert.equal(navApplyCount, 0, 'must NOT auto-download wiki_localization on metered network');
    assert.equal(stateAfterCheck.network.metered, true);
    assert.equal(stateAfterCheck.items.models_dev.status, 'awaiting_confirm');
    assert.equal(stateAfterCheck.items.wiki_localization.status, 'awaiting_confirm');

    const summary = summarizeBackgroundUpdates(stateAfterCheck.items);
    assert.equal(summary.visible, true);
    assert.equal(summary.pendingCount, 2);
    assert.equal(summary.totalBadgeCount, 2);

    // Explicit single-item confirm downloads only models_dev
    await useBackgroundUpdateStore.getState().downloadItem('models_dev');
    assert.equal(modelsApplyCount, 1);
    assert.equal(navApplyCount, 0);
    assert.equal(useBackgroundUpdateStore.getState().items.models_dev.status, 'completed');
    assert.equal(useBackgroundUpdateStore.getState().items.wiki_localization.status, 'awaiting_confirm');

    // Explicit downloadAllPending downloads remaining awaiting_confirm item
    await useBackgroundUpdateStore.getState().downloadAllPending();
    assert.equal(navApplyCount, 1);
    assert.equal(useBackgroundUpdateStore.getState().items.wiki_localization.status, 'completed');
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
  }
});

test('requiresManualReview ALWAYS blocks silent auto-apply and blind downloadAllPending even on PC/Wi-Fi', async () => {
  useBackgroundUpdateStore.getState().resetForTests();

  try {
    let skillApplyCalls = 0;
    let collectionApplyCalls = 0;

    const providers: BackgroundUpdateProvider[] = [
      {
        id: 'ugc_skills',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          return {
            hasUpdate: true,
            requiresManualReview: true,
            itemCount: 1,
            reviewReason: 'skill_permission_reapproval',
          };
        },
        async apply() {
          skillApplyCalls += 1;
          return { updated: true };
        },
      },
      {
        id: 'ugc_collections',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          return {
            hasUpdate: true,
            requiresManualReview: false,
            itemCount: 2,
          };
        },
        async apply(onProgress) {
          collectionApplyCalls += 1;
          onProgress({ progress: 100 });
          return { updated: true };
        },
      },
    ];

    await useBackgroundUpdateStore.getState().checkAll({
      providers,
      detectNetwork: async () => DESKTOP_NETWORK,
    });

    const state = useBackgroundUpdateStore.getState();
    assert.equal(state.items.ugc_skills.status, 'requires_review');
    assert.equal(state.items.ugc_skills.requiresManualReview, true);
    assert.equal(skillApplyCalls, 0, 'requiresManualReview skill must NEVER auto-apply on PC/Wi-Fi');
    assert.equal(state.items.ugc_collections.status, 'completed');
    assert.equal(collectionApplyCalls, 1);

    // Even direct downloadItem and downloadAllPending must refuse to apply requires_review
    await useBackgroundUpdateStore.getState().downloadItem('ugc_skills');
    await useBackgroundUpdateStore.getState().downloadAllPending();
    assert.equal(skillApplyCalls, 0);
    assert.equal(useBackgroundUpdateStore.getState().items.ugc_skills.status, 'requires_review');

    const summary = summarizeBackgroundUpdates(useBackgroundUpdateStore.getState().items);
    assert.equal(summary.visible, true);
    assert.equal(summary.reviewCount, 1);
    assert.equal(summary.totalBadgeCount, 1);
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
  }
});

test('cooldown skips repeated background checks while force and checkOne bypass cooldown', async () => {
  useBackgroundUpdateStore.getState().resetForTests();

  try {
    let checkCount = 0;
    const provider: BackgroundUpdateProvider = {
      id: 'models_dev',
      group: 'extension',
      cooldownMs: 30 * 60 * 1000,
      async check() {
        checkCount += 1;
        return { hasUpdate: false, currentVersion: `v${checkCount}` };
      },
      async apply() {
        return { updated: false };
      },
    };

    const t0 = Date.parse('2026-12-22T12:00:00Z');
    await useBackgroundUpdateStore.getState().checkAll({
      providers: [provider],
      detectNetwork: async () => DESKTOP_NETWORK,
      now: () => t0,
    });
    assert.equal(checkCount, 1);

    // 5 minutes later -> within 30m cooldown -> skipped
    await useBackgroundUpdateStore.getState().checkAll({
      providers: [provider],
      detectNetwork: async () => DESKTOP_NETWORK,
      now: () => t0 + 5 * 60 * 1000,
    });
    assert.equal(checkCount, 1);

    // force: true bypasses cooldown
    await useBackgroundUpdateStore.getState().checkAll({
      force: true,
      providers: [provider],
      detectNetwork: async () => DESKTOP_NETWORK,
      now: () => t0 + 5 * 60 * 1000,
    });
    assert.equal(checkCount, 2);

    // checkOne also bypasses cooldown
    await useBackgroundUpdateStore.getState().checkOne('models_dev', {
      providers: [provider],
      detectNetwork: async () => DESKTOP_NETWORK,
      now: () => t0 + 6 * 60 * 1000,
    });
    assert.equal(checkCount, 3);

    // 40 minutes later -> cooldown expired -> runs normally
    await useBackgroundUpdateStore.getState().checkAll({
      providers: [provider],
      detectNetwork: async () => DESKTOP_NETWORK,
      now: () => t0 + 46 * 60 * 1000,
    });
    assert.equal(checkCount, 4);
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
  }
});

test('provider errors are isolated and retry recovers cleanly', async () => {
  useBackgroundUpdateStore.getState().resetForTests();

  try {
    let shouldFail = true;
    const providers: BackgroundUpdateProvider[] = [
      {
        id: 'models_dev',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          if (shouldFail) throw new Error('HTTP 503 upstream unavailable');
          return { hasUpdate: true, availableVersion: '2026-12-23' };
        },
        async apply(onProgress) {
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: '2026-12-23' };
        },
      },
      {
        id: 'wiki_localization',
        group: 'extension',
        cooldownMs: 60_000,
        async check() {
          return { hasUpdate: false };
        },
        async apply() {
          return { updated: false };
        },
      },
    ];

    await useBackgroundUpdateStore.getState().checkAll({
      providers,
      detectNetwork: async () => DESKTOP_NETWORK,
    });

    const afterErr = useBackgroundUpdateStore.getState();
    assert.equal(afterErr.items.models_dev.status, 'error');
    assert.match(afterErr.items.models_dev.errorMessage ?? '', /503/);
    assert.equal(afterErr.items.wiki_localization.status, 'up_to_date');

    const errSummary = summarizeBackgroundUpdates(afterErr.items);
    assert.equal(errSummary.visible, true);
    assert.equal(errSummary.errorCount, 1);

    // Retry via checkOne recovers and auto-downloads on desktop
    shouldFail = false;
    await useBackgroundUpdateStore.getState().checkOne('models_dev', {
      detectNetwork: async () => DESKTOP_NETWORK,
    });

    const recovered = useBackgroundUpdateStore.getState();
    assert.equal(recovered.items.models_dev.status, 'completed');
    assert.equal(recovered.items.models_dev.errorMessage, null);
    assert.equal(recovered.items.models_dev.currentVersion, '2026-12-23');
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
  }
});

test('detectNetworkMetering resolves Tauri host response and falls back cleanly to navigator/desktop', async () => {
  const androidCell = await detectNetworkMetering({
    invokeFn: async <T,>(cmd: string) => {
      assert.equal(cmd, 'fgaa_network_status');
      return {
        online: true,
        metered: true,
        transport: 'cellular',
        source: 'android_native',
      } as T;
    },
  });
  assert.deepEqual(androidCell, CELLULAR_NETWORK);

  // When host command fails, fall back cleanly to navigator.connection
  const fallbackCell = await detectNetworkMetering({
    invokeFn: async () => {
      throw new Error('command unavailable');
    },
    navigatorLike: { onLine: true, connection: { type: 'cellular', saveData: false } },
  });
  assert.deepEqual(fallbackCell, {
    online: true,
    metered: true,
    transport: 'cellular',
    source: 'navigator',
  });

  // saveData flag forces metered even over wifi
  const saveDataWifi = detectNavigatorNetworkMetering({
    onLine: true,
    connection: { type: 'wifi', saveData: true },
  });
  assert.equal(saveDataWifi.metered, true);
  assert.equal(saveDataWifi.transport, 'wifi');

  // Desktop non-Android browser fallback defaults to metered: false
  const desktopFallback = detectNavigatorNetworkMetering(
    { onLine: true },
    { isAndroid: false },
  );
  assert.deepEqual(desktopFallback, {
    online: true,
    metered: false,
    transport: 'desktop',
    source: 'fallback',
  });
});

test('modelCatalog supports runtime hot-reload, subscriber notification, live lookup, and invalid-payload fallback', async () => {
  resetRuntimeModelsDevCatalogForTests();

  try {
    assert.equal(getModelsDevCatalog().generatedAt, MODELS_DEV_CATALOG.generatedAt);
    assert.equal(getAiProviderPresets().length, AI_PROVIDER_PRESETS.length);

    let notifiedCount = 0;
    const unsubscribe = subscribeModelsDevCatalog(() => {
      notifiedCount += 1;
    });

    const updatedCatalog: AiModelsDevCatalog = {
      source: 'models.dev',
      sourceUrl: 'https://models.dev',
      generatedAt: '2026-12-22',
      providers: [
        {
          id: 'deepseek',
          name: 'DeepSeek Live',
          icon: 'deepseek',
          region: 'cn',
          baseUrl: 'https://api.deepseek.com',
          docUrl: 'https://api-docs.deepseek.com',
          requiresApiKey: true,
          defaultModel: 'deepseek-v4-live',
          models: [
            {
              id: 'deepseek-v4-live',
              name: 'DeepSeek V4 Live',
              contextWindow: 256000,
              maxOutput: 16384,
              vision: true,
              reasoning: true,
              toolCall: true,
            },
          ],
        },
      ],
    };

    applyRuntimeModelsDevCatalog(updatedCatalog);
    assert.equal(notifiedCount, 1);
    assert.equal(getModelsDevCatalog().generatedAt, '2026-12-22');
    assert.equal(getAiProviderPresets().length, 1);
    assert.equal(getProviderPreset('deepseek')?.name, 'DeepSeek Live');
    assert.equal(
      inferProviderPreset({
        presetId: null,
        baseUrl: 'https://api.deepseek.com/v1',
        name: 'My DeepSeek',
        model: 'deepseek-v4-live',
      })?.defaultModel,
      'deepseek-v4-live',
    );
    assert.equal(lookupModelMetadata('deepseek-v4-live')?.contextWindow, 256000);

    // Invalid catalog payload must be rejected silently without wiping live catalog
    applyRuntimeModelsDevCatalog({
      source: 'models.dev',
      sourceUrl: 'https://models.dev',
      generatedAt: 'bad',
      providers: [],
    });
    assert.equal(notifiedCount, 1);
    assert.equal(getModelsDevCatalog().generatedAt, '2026-12-22');

    // Reset and test host cache hydration + silent error fallback
    resetRuntimeModelsDevCatalogForTests();
    assert.equal(getModelsDevCatalog().generatedAt, MODELS_DEV_CATALOG.generatedAt);

    const hydrated = await hydrateModelsDevCatalogFromHost({
      invokeFn: async <T,>(cmd: string) => {
        assert.equal(cmd, 'fgaa_ai_load_models_catalog_cache');
        return { catalog: updatedCatalog, etag: '"etag-1"', checkedAt: '2026-12-22T00:00:00Z' } as T;
      },
    });
    assert.equal(hydrated.generatedAt, '2026-12-22');
    assert.equal(lookupModelMetadata('deepseek-v4-live')?.vision, true);

    resetRuntimeModelsDevCatalogForTests();
    const fallbackOnError = await hydrateModelsDevCatalogFromHost({
      invokeFn: async () => {
        throw new Error('cache read failed');
      },
    });
    assert.equal(fallbackOnError.generatedAt, MODELS_DEV_CATALOG.generatedAt);

    unsubscribe();
  } finally {
    resetRuntimeModelsDevCatalogForTests();
  }
});

test('schedulePostBootCheck coordinates with wikiLocBridge to prevent double startup sync', () => {
  useBackgroundUpdateStore.getState().resetForTests();
  resetLocalizationSyncSchedulersForTests();

  try {
    assert.equal(isLocalizationStartupSyncManagedExternally(), false);
    const scheduled1 = useBackgroundUpdateStore.getState().schedulePostBootCheck(60_000);
    const scheduled2 = useBackgroundUpdateStore.getState().schedulePostBootCheck(60_000);
    assert.equal(scheduled1, true);
    assert.equal(scheduled2, false);
    assert.equal(isLocalizationStartupSyncManagedExternally(), true);

    // Legacy wikiLocBridge startup sync should now be suppressed
    assert.equal(scheduleStartupLocalizationSync({ delayMs: 60_000 }), false);
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
    resetLocalizationSyncSchedulersForTests();
  }
});

interface MockTauriHostEnv {
  emit: (eventName: string, payload: unknown) => void;
  timeoutCalls: Array<{ delay: number }>;
}

function makeMockChaldeaStatus(overrides: Partial<ChaldeaDataStatus> = {}): ChaldeaDataStatus {
  return {
    phase: 'ready',
    ready: true,
    hasCache: true,
    dataVersion: 20261201,
    updatedUtc: '2026-12-01T00:00:00Z',
    progress: 1,
    completedFiles: 10,
    totalFiles: 10,
    currentFile: '',
    detail: 'Ready',
    error: null,
    mirrorCn: true,
    atlasMirrorCn: true,
    servantCount: 400,
    ceCount: 2000,
    itemCount: 300,
    mcCount: 20,
    ccCount: 150,
    cacheSizeBytes: 5_000_000,
    ...overrides,
  };
}

function makeMockWikiIndex(dataVersion = 20261201): WikiIndexPayload {
  return {
    dataVersion,
    updatedUtc: '2026-12-22T00:00:00Z',
    atlasMirrorCn: true,
    servants: [],
    craftEssences: [],
    items: [],
    mysticCodes: [],
    commandCodes: [],
    classNames: {},
  };
}

function makeMockAutoStatus(
  overrides: Partial<AutomationComponentStatus> = {},
): AutomationComponentStatus {
  return {
    componentId: 'automation-core',
    state: 'ready',
    platform: 'windows',
    arch: 'x86_64',
    targetVersion: 'v6.2.0-ocr-newrev',
    maaVersion: 'v6.2.0',
    ocrRevision: 'newrev',
    installedVersion: 'v6.1.0-rc.1-ocr-dabcd468',
    previousVersion: null,
    canRollback: false,
    maaDir: 'C:/fgaa/maafw',
    ocrResourceDir: 'C:/fgaa/resource',
    downloadTotalBytes: 80_000_000,
    installedDiskBytes: 79_000_000,
    maaLoaded: true,
    maaLoadedVersion: 'v6.1.0-rc.1',
    requiresRestart: false,
    activeRouteLabel: 'direct',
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

async function withMockTauriHost<T>(
  handler: (cmd: string, args?: Record<string, unknown>) => unknown | Promise<unknown>,
  run: (env: MockTauriHostEnv) => Promise<T>,
): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  let nextCbId = 1;
  const callbacks = new Map<number, (payload: unknown) => void>();
  const eventCallbacks = new Map<string, Set<number>>();
  const timeoutCalls: Array<{ delay: number }> = [];

  (globalThis as { window?: unknown }).window = {
    __TAURI__: {},
    setTimeout: (fn: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
      timeoutCalls.push({ delay });
      return globalThis.setTimeout(fn, delay, ...args);
    },
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'plugin:event|listen') {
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

  useHostReadinessStore.getState().resetForTests({ pathsReady: true });
  useChaldeaDataStore.getState().resetForTests();
  useAutomationComponentStore.getState().resetForTests();
  useBackgroundUpdateStore.getState().resetForTests();

  const env: MockTauriHostEnv = {
    timeoutCalls,
    emit: (eventName, payload) => {
      const ids = eventCallbacks.get(eventName);
      if (!ids) return;
      for (const id of ids) {
        callbacks.get(id)?.({ event: eventName, id, payload });
      }
    },
  };

  try {
    return await run(env);
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
    useChaldeaDataStore.getState().resetForTests();
    useAutomationComponentStore.getState().resetForTests();
    useHostReadinessStore.getState().resetForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

test('8-provider order, core vs extension grouping, and summary counters behave accurately', () => {
  assert.deepEqual(BACKGROUND_UPDATE_PROVIDER_IDS, [
    'chaldea_data',
    'atlas_map_data',
    'automation_component',
    'avatar_vision',
    'models_dev',
    'ugc_collections',
    'ugc_skills',
    'wiki_localization',
  ]);

  const providers = createDefaultBackgroundUpdateProviders();
  assert.equal(providers.length, 8);
  assert.deepEqual(
    providers.map((p) => [p.id, p.group]),
    [
      ['chaldea_data', 'core'],
      ['atlas_map_data', 'core'],
      ['automation_component', 'core'],
      ['avatar_vision', 'core'],
      ['models_dev', 'extension'],
      ['ugc_collections', 'extension'],
      ['ugc_skills', 'extension'],
      ['wiki_localization', 'extension'],
    ],
  );

  useBackgroundUpdateStore.getState().resetForTests();
  try {
    const baseItems = useBackgroundUpdateStore.getState().items;
    const items = {
      ...baseItems,
      chaldea_data: {
        ...baseItems.chaldea_data,
        status: 'awaiting_confirm' as const,
        estimatedBytes: 2_000_000,
      },
      automation_component: {
        ...baseItems.automation_component,
        status: 'awaiting_confirm' as const,
        estimatedBytes: 80_000_000,
      },
      models_dev: {
        ...baseItems.models_dev,
        status: 'available' as const,
        estimatedBytes: 200_000,
      },
    };
    const summary = summarizeBackgroundUpdates(items);
    assert.equal(summary.pendingCount, 3);
    assert.equal(summary.corePendingCount, 2);
    assert.equal(summary.extensionPendingCount, 1);
    assert.equal(summary.totalEstimatedBytes, 82_200_000);
  } finally {
    useBackgroundUpdateStore.getState().resetForTests();
  }
});

test('chaldea_data provider checks manifest, forwards live progress during apply, and surfaces errors', async () => {
  const syncGate = makeDeferred<ChaldeaDataStatus>();
  let syncCalls = 0;
  let shouldFailSync = false;

  await withMockTauriHost(
    (cmd, args) => {
      if (cmd === 'chaldea_check_update') {
        assert.equal(args?.mirrorCn, true);
        return {
          ok: true,
          hasUpdate: true,
          hasLocalData: true,
          localVersion: 20261201,
          remoteVersion: 20261222,
          updatedUtc: '2026-12-22T08:00:00Z',
          pendingFiles: 3,
          estimatedBytes: 2_500_000,
          mirrorCn: true,
          message: '3 files changed',
        };
      }
      if (cmd === 'chaldea_sync_data') {
        syncCalls += 1;
        if (shouldFailSync) {
          throw new Error('Chaldea CDN 502 Bad Gateway');
        }
        return syncGate.promise;
      }
      if (cmd === 'chaldea_get_wiki_index') {
        return makeMockWikiIndex(20261222);
      }
      return undefined;
    },
    async (env) => {
      useChaldeaDataStore.setState({
        status: makeMockChaldeaStatus({ dataVersion: 20261201, mirrorCn: true }),
        bootGateActive: false,
      });

      const chaldeaProvider = createDefaultBackgroundUpdateProviders().find(
        (p) => p.id === 'chaldea_data',
      )!;

      // 1. Metered/cellular network: check ONLY, pauses in awaiting_confirm without downloading
      await useBackgroundUpdateStore.getState().checkAll({
        providers: [chaldeaProvider],
        detectNetwork: async () => CELLULAR_NETWORK,
      });
      assert.equal(syncCalls, 0, 'must NOT download Chaldea data automatically on cellular');
      const meteredItem = useBackgroundUpdateStore.getState().items.chaldea_data;
      assert.equal(meteredItem.status, 'awaiting_confirm');
      assert.equal(meteredItem.group, 'core');
      assert.equal(meteredItem.currentVersion, 'v20261201');
      assert.equal(meteredItem.availableVersion, 'v20261222');
      assert.equal(meteredItem.estimatedBytes, 2_500_000);
      assert.equal(meteredItem.summary, 'chaldea_pending_files:3');

      // 2. User confirms download: forwards live Chaldea store progress into Update Center
      const downloadPromise = useBackgroundUpdateStore.getState().downloadItem('chaldea_data');
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(syncCalls, 1);

      env.emit(
        CHALDEA_DATA_STATUS_EVENT,
        makeMockChaldeaStatus({
          phase: 'downloading',
          ready: false,
          progress: 0.48,
          currentFile: 'servants.json',
          detail: 'Downloading servants.json',
        }),
      );
      await new Promise((r) => setTimeout(r, 10));

      const midItem = useBackgroundUpdateStore.getState().items.chaldea_data;
      assert.equal(midItem.status, 'downloading');
      assert.equal(midItem.progress, 48);
      assert.equal(midItem.progressDetail, 'Downloading servants.json');

      syncGate.resolve(
        makeMockChaldeaStatus({
          phase: 'ready',
          ready: true,
          hasCache: true,
          dataVersion: 20261222,
          updatedUtc: '2026-12-22T08:00:00Z',
          progress: 1,
        }),
      );
      await downloadPromise;

      const doneItem = useBackgroundUpdateStore.getState().items.chaldea_data;
      assert.equal(doneItem.status, 'completed');
      assert.equal(doneItem.progress, 100);
      assert.equal(doneItem.currentVersion, 'v20261222');

      // 3. Error during background Chaldea sync transitions Update Center item cleanly to error
      shouldFailSync = true;
      await useBackgroundUpdateStore.getState().downloadItem('chaldea_data');
      const errItem = useBackgroundUpdateStore.getState().items.chaldea_data;
      assert.equal(errItem.status, 'error');
      assert.match(errItem.errorMessage ?? '', /502/);
    },
  );
});

test('automation_component provider detects version drift, forwards progress, and persists requiresRestart', async () => {
  const installGate = makeDeferred<ComponentActionResult>();
  let installCalls = 0;

  await withMockTauriHost(
    (cmd) => {
      if (cmd === 'automation_component_status') {
        return makeMockAutoStatus({
          state: 'ready',
          installedVersion: 'v6.1.0-rc.1-ocr-dabcd468',
          targetVersion: 'v6.2.0-ocr-newrev',
          downloadTotalBytes: 80_000_000,
          maaLoaded: true,
        });
      }
      if (cmd === 'automation_component_install') {
        installCalls += 1;
        return installGate.promise;
      }
      return undefined;
    },
    async (env) => {
      const autoProvider = createDefaultBackgroundUpdateProviders().find(
        (p) => p.id === 'automation_component',
      )!;

      // 1. On cellular, check detects version mismatch and waits for user confirmation
      await useBackgroundUpdateStore.getState().checkAll({
        providers: [autoProvider],
        detectNetwork: async () => CELLULAR_NETWORK,
      });
      assert.equal(installCalls, 0, 'must NOT install Maa update automatically on cellular');
      const pending = useBackgroundUpdateStore.getState().items.automation_component;
      assert.equal(pending.status, 'awaiting_confirm');
      assert.equal(pending.group, 'core');
      assert.equal(pending.currentVersion, 'v6.1.0-rc.1-ocr-dabcd468');
      assert.equal(pending.availableVersion, 'v6.2.0-ocr-newrev');
      assert.equal(pending.estimatedBytes, 80_000_000);

      // 2. Confirm download: forwards progress and records requiresRestart when Maa is loaded
      const applyPromise = useBackgroundUpdateStore.getState().downloadItem('automation_component');
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(installCalls, 1);

      const progressPayload: AutomationComponentProgress = {
        state: 'downloading',
        phase: 'downloading',
        currentFileId: 'maafw',
        currentFileLabel: 'MaaFramework-v6.2.0.zip',
        currentRoute: 'direct',
        currentRouteThirdParty: false,
        downloadedBytes: 40_000_000,
        totalBytes: 80_000_000,
        speedBytesPerSec: 10_000_000,
        completedFiles: 0,
        totalFiles: 2,
        message: 'Downloading MaaFramework',
      };
      env.emit('automation-component-progress', progressPayload);
      await new Promise((r) => setTimeout(r, 10));

      const mid = useBackgroundUpdateStore.getState().items.automation_component;
      assert.equal(mid.status, 'downloading');
      assert.equal(mid.progress, 50);
      assert.equal(mid.progressDetail, 'MaaFramework-v6.2.0.zip');

      installGate.resolve({
        ok: true,
        requiresRestart: true,
        message: '自动化组件已更新，重启后生效',
        status: makeMockAutoStatus({
          state: 'ready',
          installedVersion: 'v6.2.0-ocr-newrev',
          targetVersion: 'v6.2.0-ocr-newrev',
          requiresRestart: true,
        }),
      });
      await applyPromise;

      const completed = useBackgroundUpdateStore.getState().items.automation_component;
      assert.equal(completed.status, 'completed');
      assert.equal(completed.progress, 100);
      assert.equal(completed.currentVersion, 'v6.2.0-ocr-newrev');
      assert.equal(completed.requiresRestart, true);
    },
  );
});

test('boot gate passes immediately on local Chaldea cache hit without blind 4.5s sync, and passes when Maa has installedVersion', async () => {
  let chaldeaSyncCalls = 0;

  await withMockTauriHost(
    (cmd) => {
      if (cmd === 'chaldea_data_status') {
        return makeMockChaldeaStatus({ phase: 'ready', ready: true, dataVersion: 20261201 });
      }
      if (cmd === 'chaldea_get_wiki_index') {
        return makeMockWikiIndex(20261201);
      }
      if (cmd === 'chaldea_sync_data') {
        chaldeaSyncCalls += 1;
        return makeMockChaldeaStatus();
      }
      return undefined;
    },
    async (env) => {
      await useChaldeaDataStore.getState().initAtAppBoot();
      const st = useChaldeaDataStore.getState();
      assert.equal(st.bootGateActive, false);
      assert.equal(st.wikiIndex?.dataVersion, 20261201);
      assert.equal(chaldeaSyncCalls, 0, 'local cache hit must NOT call chaldea_sync_data directly');
      assert.equal(
        env.timeoutCalls.some((c) => c.delay === 4500),
        false,
        'must NOT schedule blind 4500ms background sync timer',
      );
    },
  );

  // Automation boot gate: existing installedVersion bypasses boot screen even if update/repair is pending
  assert.equal(
    isAutomationComponentReadyForBoot({ state: 'needs_repair', installedVersion: 'v6.0.0' }),
    true,
  );
  assert.equal(
    isAutomationComponentReadyForBoot({ state: 'missing', installedVersion: null }),
    false,
  );
  assert.equal(isAutomationComponentReadyForBoot({ state: 'needs_repair' }), false);
});

test('automation_component provider detects error state with missing install as pending update instead of up_to_date', async () => {
  let installCalls = 0;

  await withMockTauriHost(
    (cmd) => {
      if (cmd === 'automation_component_status') {
        return makeMockAutoStatus({
          state: 'error',
          installedVersion: null,
          targetVersion: 'v6.1.0-rc.1-ocr-dabcd468',
          downloadTotalBytes: 80_000_000,
          lastError: 'Previous download failed',
        });
      }
      if (cmd === 'automation_component_install') {
        installCalls += 1;
        return {
          ok: true,
          requiresRestart: false,
          message: '安装成功',
          status: makeMockAutoStatus({
            state: 'ready',
            installedVersion: 'v6.1.0-rc.1-ocr-dabcd468',
            targetVersion: 'v6.1.0-rc.1-ocr-dabcd468',
            maaLoaded: true,
          }),
        } satisfies ComponentActionResult;
      }
      return undefined;
    },
    async () => {
      const autoProvider = createDefaultBackgroundUpdateProviders().find(
        (p) => p.id === 'automation_component',
      )!;

      // On cellular, must surface awaiting_confirm rather than falsely marking up_to_date
      await useBackgroundUpdateStore.getState().checkAll({
        providers: [autoProvider],
        detectNetwork: async () => CELLULAR_NETWORK,
      });
      assert.equal(installCalls, 0);
      const item = useBackgroundUpdateStore.getState().items.automation_component;
      assert.equal(item.status, 'awaiting_confirm');
      assert.equal(item.availableVersion, 'v6.1.0-rc.1-ocr-dabcd468');
    },
  );
});

test('atlas_map_data provider checks all 5 regions and downloads incrementally through BackgroundUpdateStore', async () => {
  let checkRegionArg: unknown = 'unset';
  let updateRegionArg: unknown = 'unset';

  await withMockTauriHost(
    (cmd, args) => {
      if (cmd === 'fgaa_atlas_map_check_update') {
        checkRegionArg = (args as { region?: string | null })?.region;
        return {
          ok: true,
          region: 'ALL',
          hasUpdate: true,
          hasLocalData: false,
          currentHash: null,
          availableHash: '5/5 · e037e4',
          remoteTimestamp: 1798448461,
          estimatedBytes: 6_750_000,
          warCount: 0,
          questCount: 0,
          syncedRegions: 0,
          totalRegions: 5,
          pendingRegions: ['JP', 'CN', 'NA', 'TW', 'KR'],
          message: 'Atlas map data update available (5 region(s))',
        };
      }
      if (cmd === 'fgaa_atlas_map_update') {
        updateRegionArg = (args as { region?: string | null })?.region;
        return {
          ok: true,
          updated: true,
          region: 'ALL',
          hash: '5/5 · e037e4',
          warCount: 251,
          questCount: 16104,
          bytesWritten: 21_500_000,
          syncedRegions: 5,
          totalRegions: 5,
          updatedRegions: ['JP', 'CN', 'NA', 'TW', 'KR'],
          message: 'Updated Atlas map data (5/5 regions)',
        };
      }
      return undefined;
    },
    async () => {
      assert.ok(BACKGROUND_UPDATE_PROVIDER_IDS.includes('atlas_map_data'));
      const atlasProvider = createDefaultBackgroundUpdateProviders().find(
        (p) => p.id === 'atlas_map_data',
      )!;
      assert.equal(atlasProvider.group, 'core');

      await useBackgroundUpdateStore.getState().checkAll({
        force: true,
        providers: [atlasProvider],
        detectNetwork: async () => WIFI_NETWORK,
      });

      assert.equal(checkRegionArg, null);
      assert.equal(updateRegionArg, null);
      const item = useBackgroundUpdateStore.getState().items.atlas_map_data;
      assert.equal(item.status, 'completed');
      assert.equal(item.currentVersion, '5/5 · e037e4');
      assert.equal(item.summary, 'atlas_map_counts:5/5:251:16104');
    },
  );
});
