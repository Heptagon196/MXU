import assert from 'node:assert/strict';
import test from 'node:test';
import { useBackgroundUpdateStore } from '../../src/fgaa/updates/backgroundUpdateStore';
import {
  AVATAR_VISION_OTA_PROGRESS_EVENT,
  AVATAR_VISION_SUMMARY_INDEX_ONLY,
  AVATAR_VISION_SUMMARY_MODEL_AND_INDEX,
  PROVIDER_COOLDOWN_MS,
  createAvatarVisionProvider,
  createDefaultBackgroundUpdateProviders,
  type AvatarVisionOtaCheckOnlyResponse,
  type AvatarVisionOtaInstallResponse,
  type AvatarVisionOtaProgressEvent,
} from '../../src/fgaa/updates/providers';
import {
  BACKGROUND_UPDATE_PROVIDER_GROUPS,
  BACKGROUND_UPDATE_PROVIDER_IDS,
  type BackgroundUpdateProgressUpdate,
  type NetworkMeteringInfo,
} from '../../src/fgaa/updates/types';
import {
  updatesEnUS,
  updatesJaJP,
  updatesKoKR,
  updatesZhCN,
  updatesZhTW,
} from '../../src/fgaa/updates/updatesI18n';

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

interface MockTauriEnv {
  emit: (eventName: string, payload: unknown) => void;
  activeListenerCount: (eventName: string) => number;
  invokedCommands: Array<{ cmd: string; args?: Record<string, unknown> }>;
}

async function withMockTauriEnv<T>(
  handler: (cmd: string, args?: Record<string, unknown>) => unknown | Promise<unknown>,
  run: (env: MockTauriEnv) => Promise<T>,
): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  let nextCbId = 1;
  const callbacks = new Map<number, (payload: unknown) => void>();
  const eventCallbacks = new Map<string, Set<number>>();
  const invokedCommands: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

  (globalThis as { window?: unknown }).window = {
    __TAURI__: {},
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
        if (cmd === 'plugin:event|unlisten') {
          const eventName = String(args?.event ?? '');
          const eventId = Number(args?.eventId ?? 0);
          eventCallbacks.get(eventName)?.delete(eventId);
          return undefined;
        }
        invokedCommands.push({ cmd, args });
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

  useBackgroundUpdateStore.getState().resetForTests();

  const env: MockTauriEnv = {
    invokedCommands,
    activeListenerCount: (eventName: string) => eventCallbacks.get(eventName)?.size ?? 0,
    emit: (eventName: string, payload: unknown) => {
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
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

test('avatar_vision provider is registered in core group with 6h cooldown', () => {
  assert.ok(BACKGROUND_UPDATE_PROVIDER_IDS.includes('avatar_vision'));
  assert.equal(BACKGROUND_UPDATE_PROVIDER_GROUPS.avatar_vision, 'core');
  assert.equal(PROVIDER_COOLDOWN_MS.avatar_vision, 6 * 60 * 60 * 1000);

  const provider = createDefaultBackgroundUpdateProviders().find((p) => p.id === 'avatar_vision');
  assert.ok(provider, 'avatar_vision must be present in default providers');
  assert.equal(provider.group, 'core');
  assert.equal(provider.cooldownMs, 6 * 60 * 60 * 1000);
});

test('avatar_vision provider returns clean no-op in non-Tauri browser preview mode', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  delete (globalThis as { window?: unknown }).window;
  try {
    const provider = createAvatarVisionProvider();
    const checkRes = await provider.check();
    assert.deepEqual(checkRes, { hasUpdate: false });

    const progressUpdates: BackgroundUpdateProgressUpdate[] = [];
    const applyRes = await provider.apply((u) => progressUpdates.push(u));
    assert.deepEqual(applyRes, { updated: false });
    assert.equal(progressUpdates.length, 0);
  } finally {
    if (prevWindow !== undefined) {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

test('avatar_vision check() maps model+index vs index-only summaries, up_to_date, unconfigured, and errors', async () => {
  let nextCheckResponse: AvatarVisionOtaCheckOnlyResponse = {
    configured: true,
    hasUpdate: true,
    currentVersion: 'icon-embed-v2.0.0__20261220',
    availableVersion: 'icon-embed-v2.0.0__20261224',
    currentIndexVersion: '20261220',
    availableIndexVersion: '20261224',
    requiresModelDownload: false,
    estimatedBytes: 4_048_120,
    manifestUrl: 'https://github.com/Heptagon196/FGAA-vision-data/releases/download/avatar-vision-v2/avatar-vision-manifest.json',
    reason: null,
    message: 'Index update available',
  };

  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'avatar_vision_ota_check_only') {
        return nextCheckResponse;
      }
      return undefined;
    },
    async (env) => {
      const provider = createAvatarVisionProvider();

      // 1. Index-only incremental update
      const indexOnly = await provider.check();
      assert.equal(indexOnly.hasUpdate, true);
      assert.equal(indexOnly.currentVersion, 'icon-embed-v2.0.0__20261220');
      assert.equal(indexOnly.availableVersion, 'icon-embed-v2.0.0__20261224');
      assert.equal(indexOnly.estimatedBytes, 4_048_120);
      assert.equal(indexOnly.summary, AVATAR_VISION_SUMMARY_INDEX_ONLY);
      assert.deepEqual(env.invokedCommands[0], {
        cmd: 'avatar_vision_ota_check_only',
        args: { manifestUrl: null },
      });

      // 2. Full model + index update
      nextCheckResponse = {
        ...nextCheckResponse,
        currentVersion: null,
        availableVersion: 'icon-embed-v2.0.0__20261224',
        requiresModelDownload: true,
        estimatedBytes: 10_674_788,
      };
      const modelAndIndex = await provider.check();
      assert.equal(modelAndIndex.hasUpdate, true);
      assert.equal(modelAndIndex.currentVersion, '20261220');
      assert.equal(modelAndIndex.availableVersion, 'icon-embed-v2.0.0__20261224');
      assert.equal(modelAndIndex.estimatedBytes, 10_674_788);
      assert.equal(modelAndIndex.summary, AVATAR_VISION_SUMMARY_MODEL_AND_INDEX);

      // 3. Up to date (reason: null and reason: 'up_to_date')
      nextCheckResponse = {
        ...nextCheckResponse,
        hasUpdate: false,
        currentVersion: 'icon-embed-v2.0.0__20261224',
        availableVersion: null,
        estimatedBytes: null,
        reason: null,
      };
      const upToDate = await provider.check();
      assert.deepEqual(upToDate, {
        hasUpdate: false,
        currentVersion: 'icon-embed-v2.0.0__20261224',
      });

      nextCheckResponse = { ...nextCheckResponse, reason: 'up_to_date' };
      const upToDateWithReason = await provider.check();
      assert.equal(upToDateWithReason.hasUpdate, false);

      // 4. Unconfigured returns hasUpdate: false without throwing
      nextCheckResponse = {
        ...nextCheckResponse,
        configured: false,
        hasUpdate: false,
        currentVersion: null,
        currentIndexVersion: null,
        reason: 'not_configured',
      };
      const unconfigured = await provider.check();
      assert.deepEqual(unconfigured, { hasUpdate: false, currentVersion: null });

      // 5. Unsupported schema error throws clearly
      nextCheckResponse = {
        ...nextCheckResponse,
        configured: true,
        hasUpdate: false,
        reason: 'unsupported_schema',
        message: 'Manifest schemaVersion 3 is not supported; please update the app',
      };
      await assert.rejects(
        () => provider.check(),
        /Manifest schemaVersion 3 is not supported/,
      );
    },
  );
});

test('avatar_vision apply() subscribes to progress events, installs, handles up_to_date/rejected, and always unsubscribes', async () => {
  const installGate = makeDeferred<AvatarVisionOtaInstallResponse>();
  let installHandler: () => Promise<AvatarVisionOtaInstallResponse> = () => installGate.promise;
  let lastInstallArgs: Record<string, unknown> | undefined;

  const manifestUrl =
    'https://github.com/Heptagon196/FGAA-vision-data/releases/download/avatar-vision-v2/avatar-vision-manifest.json';

  await withMockTauriEnv(
    (cmd, args) => {
      if (cmd === 'avatar_vision_ota_check_only') {
        return {
          configured: true,
          hasUpdate: true,
          currentVersion: 'icon-embed-v2.0.0__20261220',
          availableVersion: 'icon-embed-v2.0.0__20261224',
          currentIndexVersion: '20261220',
          availableIndexVersion: '20261224',
          requiresModelDownload: true,
          estimatedBytes: 10_674_788,
          manifestUrl,
          reason: null,
          message: 'Update available',
        } satisfies AvatarVisionOtaCheckOnlyResponse;
      }
      if (cmd === 'avatar_vision_ota_check_and_install') {
        lastInstallArgs = args;
        return installHandler();
      }
      return undefined;
    },
    async (env) => {
      const provider = createAvatarVisionProvider();

      // 1. Check via BackgroundUpdateStore on cellular -> awaiting_confirm (never auto-installs)
      await useBackgroundUpdateStore.getState().checkAll({
        providers: [provider],
        detectNetwork: async () => CELLULAR_NETWORK,
      });
      const pending = useBackgroundUpdateStore.getState().items.avatar_vision;
      assert.equal(pending.status, 'awaiting_confirm');
      assert.equal(pending.group, 'core');
      assert.equal(pending.summary, AVATAR_VISION_SUMMARY_MODEL_AND_INDEX);
      assert.equal(pending.estimatedBytes, 10_674_788);
      assert.equal(env.activeListenerCount(AVATAR_VISION_OTA_PROGRESS_EVENT), 0);

      // 2. Confirm download -> subscribes to avatar-vision-ota-progress and forwards progress
      const downloadPromise = useBackgroundUpdateStore.getState().downloadItem('avatar_vision');
      await new Promise((r) => setTimeout(r, 15));

      assert.equal(env.activeListenerCount(AVATAR_VISION_OTA_PROGRESS_EVENT), 1);
      assert.deepEqual(lastInstallArgs, { manifestUrl });

      // Explicit percent payload
      env.emit(AVATAR_VISION_OTA_PROGRESS_EVENT, {
        phase: 'downloading_model',
        downloadedBytes: 3_313_334,
        totalBytes: 6_626_668,
        percent: 50,
        detail: 'fgaa-icon-embed-mnv3s-v2.onnx',
      } satisfies AvatarVisionOtaProgressEvent);
      await new Promise((r) => setTimeout(r, 10));

      let mid = useBackgroundUpdateStore.getState().items.avatar_vision;
      assert.equal(mid.status, 'downloading');
      assert.equal(mid.progress, 50);
      assert.equal(mid.progressDetail, 'fgaa-icon-embed-mnv3s-v2.onnx');

      // Fallback byte ratio when percent is null
      env.emit(AVATAR_VISION_OTA_PROGRESS_EVENT, {
        phase: 'downloading_index',
        downloadedBytes: 3_000_000,
        totalBytes: 4_000_000,
        percent: null,
        detail: 'avatar-vision-index.zip',
      } satisfies AvatarVisionOtaProgressEvent);
      await new Promise((r) => setTimeout(r, 10));

      mid = useBackgroundUpdateStore.getState().items.avatar_vision;
      assert.equal(mid.progress, 75);
      assert.equal(mid.progressDetail, 'avatar-vision-index.zip');

      // Complete installation
      installGate.resolve({
        status: 'installed',
        activeVersion: 'icon-embed-v2.0.0__20261224',
        previousVersion: 'icon-embed-v2.0.0__20261220',
        indexVersion: '20261224',
        modelSha256: 'e5318b021f3233b2bf1e490486522b640880a7d191fbc72422d2a32a2eaa7cf4',
        reason: null,
        message: 'Installed icon-embed-v2.0.0__20261224',
      });
      await downloadPromise;

      assert.equal(
        env.activeListenerCount(AVATAR_VISION_OTA_PROGRESS_EVENT),
        0,
        'progress listener must be unsubscribed after install',
      );
      const completed = useBackgroundUpdateStore.getState().items.avatar_vision;
      assert.equal(completed.status, 'completed');
      assert.equal(completed.progress, 100);
      assert.equal(completed.currentVersion, 'icon-embed-v2.0.0__20261224');

      // 3. Direct apply when backend returns up_to_date
      installHandler = async () => ({
        status: 'up_to_date',
        activeVersion: 'icon-embed-v2.0.0__20261224',
        previousVersion: 'icon-embed-v2.0.0__20261220',
        indexVersion: '20261224',
        modelSha256: 'e5318b021f3233b2bf1e490486522b640880a7d191fbc72422d2a32a2eaa7cf4',
        reason: null,
        message: 'Already up to date',
      });
      const upToDateRes = await provider.apply(() => {});
      assert.equal(upToDateRes.updated, false);
      assert.equal(upToDateRes.currentVersion, 'icon-embed-v2.0.0__20261224');
      assert.equal(env.activeListenerCount(AVATAR_VISION_OTA_PROGRESS_EVENT), 0);

      // 4. Backend returns rejected -> throws clear error & unsubscribes cleanly
      installHandler = async () => ({
        status: 'rejected',
        activeVersion: 'icon-embed-v2.0.0__20261224',
        previousVersion: 'icon-embed-v2.0.0__20261220',
        indexVersion: null,
        modelSha256: null,
        reason: 'sha256_mismatch',
        message: 'Index manifest model_sha256 does not match installed model',
      });
      await assert.rejects(
        () => provider.apply(() => {}),
        /Index manifest model_sha256 does not match installed model/,
      );
      assert.equal(
        env.activeListenerCount(AVATAR_VISION_OTA_PROGRESS_EVENT),
        0,
        'progress listener must be unsubscribed after rejected install',
      );

      // Verify store captures rejected error cleanly
      await useBackgroundUpdateStore.getState().downloadItem('avatar_vision');
      const errItem = useBackgroundUpdateStore.getState().items.avatar_vision;
      assert.equal(errItem.status, 'error');
      assert.match(errItem.errorMessage ?? '', /model_sha256/);
      assert.equal(env.activeListenerCount(AVATAR_VISION_OTA_PROGRESS_EVENT), 0);
    },
  );
});

test('all 5 locale bundles provide non-empty avatar_vision provider and summary translations', () => {
  const bundles = [
    ['zh-CN', updatesZhCN],
    ['zh-TW', updatesZhTW],
    ['en-US', updatesEnUS],
    ['ja-JP', updatesJaJP],
    ['ko-KR', updatesKoKR],
  ] as const;

  for (const [locale, bundle] of bundles) {
    const providerEntry = bundle.updates.providers.avatar_vision;
    assert.ok(providerEntry, `${locale}: missing updates.providers.avatar_vision`);
    assert.ok(providerEntry.title.trim().length > 0, `${locale}: empty title`);
    assert.ok(providerEntry.desc.trim().length > 0, `${locale}: empty desc`);

    const summaryEntry = bundle.updates.summary;
    assert.ok(summaryEntry, `${locale}: missing updates.summary`);
    assert.ok(
      summaryEntry.avatar_vision_model_and_index.trim().length > 0,
      `${locale}: empty avatar_vision_model_and_index`,
    );
    assert.ok(
      summaryEntry.avatar_vision_index_only.trim().length > 0,
      `${locale}: empty avatar_vision_index_only`,
    );
  }
});
