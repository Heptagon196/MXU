import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type ViteDevServer } from 'vite';
import { globalDefaults } from '../../src/fgaa/globalSettings.ts';
import type { Instance } from '../../src/types/interface.ts';
import type { OverlayPresetDeps } from '../../src/fgaa/useOverlayPresets.ts';

let server: ViteDevServer;
let mod: typeof import('../../src/fgaa/useOverlayPresets.ts');

before(async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  server = await createServer({
    root,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-overlay-queue-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(root, 'src') } },
    appType: 'custom',
  });
  mod = await server.ssrLoadModule('/src/fgaa/useOverlayPresets.ts');
});

after(async () => {
  await server?.close();
});

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('OverlayPublishQueue never drops a newer desired payload when an older in-flight publish fails', async () => {
  const sentOrder: string[] = [];
  let rejectFirst!: (err: Error) => void;
  let callIndex = 0;

  const queue = new mod.OverlayPublishQueue<number>({
    send: (payload) => {
      callIndex += 1;
      sentOrder.push(payload);
      if (callIndex === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return Promise.resolve(callIndex);
    },
  });

  // Start sending A, then while A is in flight enqueue B.
  queue.enqueue('payload-A');
  await flushMicrotasks();
  assert.deepEqual(sentOrder, ['payload-A']);

  queue.enqueue('payload-B');
  // Now A fails -> queue MUST immediately send B instead of dropping it!
  rejectFirst(new Error('transient IPC error'));
  await flushMicrotasks();
  await flushMicrotasks();

  assert.deepEqual(sentOrder, ['payload-A', 'payload-B']);
  assert.equal(queue.isPending(), false);
  queue.stop();
});

test('OverlayPublishQueue runs bounded exponential backoff retries and cancels retry when newer payload arrives', async () => {
  const scheduled: Array<{ fn: () => void; delayMs: number }> = [];
  const cleared: number[] = [];
  let nextHandle = 1;
  const attempts: string[] = [];
  const errors: Array<{ retrying: boolean; attempt: number }> = [];

  let shouldFail = true;
  const queue = new mod.OverlayPublishQueue<void>({
    maxRetries: 3,
    baseRetryDelayMs: 100,
    scheduleTimer: (fn, delayMs) => {
      const id = nextHandle++;
      scheduled.push({ fn, delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      cleared.push(handle as unknown as number);
    },
    send: async (payload) => {
      attempts.push(payload);
      if (shouldFail) throw new Error('offline');
    },
    onError: (_err, retrying, attempt) => {
      errors.push({ retrying, attempt });
    },
  });

  queue.enqueue('state-1');
  await flushMicrotasks();
  assert.equal(attempts.length, 1);
  assert.deepEqual(errors, [{ retrying: true, attempt: 1 }]);
  assert.equal(scheduled[0].delayMs, 100);

  // Trigger retry 1 (fails -> backoff 200ms)
  scheduled[0].fn();
  await flushMicrotasks();
  assert.equal(attempts.length, 2);
  assert.equal(scheduled[1].delayMs, 200);

  // Newer payload arrives while retry 2 is waiting -> cancels timer and sends immediately!
  shouldFail = false;
  queue.enqueue('state-2');
  await flushMicrotasks();
  assert.ok(cleared.length >= 1);
  assert.deepEqual(attempts, ['state-1', 'state-1', 'state-2']);
  assert.equal(queue.isPending(), false);

  // Verify hard retry cap stops after maxRetries.
  shouldFail = true;
  const cappedScheduled: Array<() => void> = [];
  const cappedErrors: Array<{ retrying: boolean; attempt: number }> = [];
  const capped = new mod.OverlayPublishQueue<void>({
    maxRetries: 2,
    baseRetryDelayMs: 50,
    scheduleTimer: (fn) => {
      cappedScheduled.push(fn);
      return cappedScheduled.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {},
    send: async () => {
      throw new Error('permanent failure');
    },
    onError: (_err, retrying, attempt) => {
      cappedErrors.push({ retrying, attempt });
    },
  });
  capped.enqueue('bad');
  await flushMicrotasks();
  assert.equal(cappedScheduled.length, 1);
  cappedScheduled[0]();
  await flushMicrotasks();
  assert.equal(cappedScheduled.length, 2);
  cappedScheduled[1]();
  await flushMicrotasks();
  // 3rd failure exceeds maxRetries=2 -> no further timer scheduled, retrying=false.
  assert.equal(cappedScheduled.length, 2);
  assert.deepEqual(cappedErrors, [
    { retrying: true, attempt: 1 },
    { retrying: true, attempt: 2 },
    { retrying: false, attempt: 3 },
  ]);
  queue.stop();
  capped.stop();
});

test('targeted dependency equality ignores unrelated store fields and flags urgent SQ/deletion updates', () => {
  const selectedTasks = [
    { id: 't1', taskName: 'FGAA.FP', enabled: true, expanded: false, optionValues: {} },
  ];
  const rawInst1: Instance[] = [
    {
      id: 'home',
      name: 'Default',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks,
    },
  ];
  // Unrelated field `isRunning` changes, producing a new Instance object with identical overlay fields.
  const rawInst2: Instance[] = [
    {
      ...rawInst1[0],
      isRunning: true,
    },
  ];
  const baseLibrary = {
    version: 1 as const,
    entries: [{ id: 'cfg-1', data: { autoskill_name: 'A' } }],
  };
  const baseDeps: OverlayPresetDeps = {
    projectInterface: null,
    configPersistenceReady: true,
    rawInstances: rawInst1,
    instances: mod.projectOverlayInstances(rawInst1),
    battleLibrary: baseLibrary,
    battleBlocked: false,
    battleLoading: false,
    globalsValues: { ...globalDefaults, hide_sq_in_ap_resources: false },
    globalsServerOverrides: {},
    globalsBlocked: false,
    globalsLoading: false,
    ownerId: 'home',
    activeServer: 'Cn',
    installedGames: [{ packageName: 'com.bilibili.fatego', label: 'FGO CN', server: 'Cn' }],
    navCatalogSnapshot: null,
  };

  // Unrelated instance runtime flag change -> deps are equal (no rebuild!).
  const unrelatedNext: OverlayPresetDeps = {
    ...baseDeps,
    rawInstances: rawInst2,
    instances: mod.projectOverlayInstances(rawInst2),
  };
  assert.equal(mod.areOverlayPresetDepsEqual(baseDeps, unrelatedNext), true);

  // Adding a new battle config -> deps differ, non-urgent (debounced).
  const addedNext: OverlayPresetDeps = {
    ...baseDeps,
    battleLibrary: {
      version: 1,
      entries: [...baseLibrary.entries, { id: 'cfg-2', data: { autoskill_name: 'B' } }],
    },
  };
  assert.equal(mod.areOverlayPresetDepsEqual(baseDeps, addedNext), false);
  assert.equal(mod.isUrgentOverlayUpdate(baseDeps, addedNext), false);

  // Deleting a battle config -> urgent (immediate flush to invalidate stale Rust snapshot).
  const deletedNext: OverlayPresetDeps = {
    ...baseDeps,
    battleLibrary: { version: 1, entries: [] },
  };
  assert.equal(mod.isUrgentOverlayUpdate(baseDeps, deletedNext), true);

  // Flipping hide_sq_in_ap_resources in serverOverrides -> urgent!
  const sqOverrideFlip: OverlayPresetDeps = {
    ...baseDeps,
    globalsServerOverrides: { Jp: { hide_sq_in_ap_resources: true } },
  };
  assert.equal(mod.isUrgentOverlayUpdate(baseDeps, sqOverrideFlip), true);

  // Disconnecting owner -> urgent!
  const disconnectNext: OverlayPresetDeps = {
    ...baseDeps,
    ownerId: null,
  };
  assert.equal(mod.isUrgentOverlayUpdate(baseDeps, disconnectNext), true);

  // Store hydration transitioning blocked/loading -> ready is urgent (Issue #7).
  assert.equal(
    mod.isUrgentOverlayUpdate({ ...baseDeps, battleBlocked: true }, { ...baseDeps, battleBlocked: false }),
    true,
  );
  assert.equal(
    mod.isUrgentOverlayUpdate(
      { ...baseDeps, globalsLoading: true },
      { ...baseDeps, globalsLoading: false },
    ),
    true,
  );
  assert.equal(
    mod.isUrgentOverlayUpdate(
      { ...baseDeps, configPersistenceReady: false },
      { ...baseDeps, configPersistenceReady: true },
    ),
    true,
  );

  // Adding or updating a configured task while connected is urgent so switching immediately
  // to FGO never leaves the overlay presets stale behind a suspended debounce timer (Issue #7).
  const addedTaskInst: Instance[] = [
    {
      ...rawInst1[0],
      selectedTasks: [
        ...selectedTasks,
        { id: 't2', taskName: 'FGAA.Battle', enabled: true, expanded: false, optionValues: {} },
      ],
    },
  ];
  assert.equal(
    mod.isUrgentOverlayUpdate(baseDeps, {
      ...baseDeps,
      rawInstances: addedTaskInst,
      instances: mod.projectOverlayInstances(addedTaskInst),
    }),
    true,
  );
});

test('resolveEffectiveOverlayOwnerId falls back to connected instance when stored ownerId is null or stale (Issue #7)', () => {
  const instances = [{ id: 'default' }, { id: 'alt' }];

  // Stored ownerId is null, but Home shows Connected on 'default' -> resolves 'default'.
  assert.equal(
    mod.resolveEffectiveOverlayOwnerId(instances, null, { default: 'Connected' }),
    'default',
  );

  // Stored ownerId points to a deleted instance while 'alt' is Connected -> resolves 'alt'.
  assert.equal(
    mod.resolveEffectiveOverlayOwnerId(instances, 'deleted-id', { alt: 'Connected' }),
    'alt',
  );

  // Stored ownerId is valid and connected -> keeps stored ownerId.
  assert.equal(
    mod.resolveEffectiveOverlayOwnerId(instances, 'default', { default: 'Connected' }),
    'default',
  );

  // Stored ownerId is valid but another instance is explicitly Connected -> prefers Connected instance.
  assert.equal(
    mod.resolveEffectiveOverlayOwnerId(instances, 'default', { default: 'Disconnected', alt: 'Connected' }),
    'alt',
  );

  // Stored ownerId is explicitly Disconnected and no other instance is Connected -> null (Issue #7).
  assert.equal(
    mod.resolveEffectiveOverlayOwnerId(instances, 'default', { default: 'Disconnected' }),
    null,
  );

  // Legacy callers/tests that don't populate status map keep valid storedOwnerId when status is undefined.
  assert.equal(
    mod.resolveEffectiveOverlayOwnerId(instances, 'default', {}),
    'default',
  );

  // No owner and nothing connected -> null.
  assert.equal(
    mod.resolveEffectiveOverlayOwnerId(instances, null, { default: 'Disconnected' }),
    null,
  );
});

test('OverlayPublishQueue.whenIdle resolves only after in-flight publish finishes', async () => {
  let resolveSend!: (rev: number) => void;
  let settled = false;
  const queue = new mod.OverlayPublishQueue<number>({
    send: () =>
      new Promise<number>((resolve) => {
        resolveSend = resolve;
      }),
  });

  queue.enqueue('snap-1');
  const waitPromise = queue.whenIdle().then(() => {
    settled = true;
  });
  await flushMicrotasks();
  assert.equal(settled, false);

  resolveSend(7);
  await waitPromise;
  assert.equal(settled, true);
  queue.stop();
});

test('shouldDeferInitialOverlayPublish avoids clobbering Rust overlay registry during Android Tauri boot/reload while invalidating genuinely blocked stores once hydrated', () => {
  const readyDeps: OverlayPresetDeps = {
    projectInterface: {
      name: 'FGAA',
      resource: [],
      controller: [],
      task: [],
    } as never,
    configPersistenceReady: true,
    rawInstances: [],
    instances: [],
    battleLibrary: { version: 1, entries: [] },
    battleBlocked: false,
    battleLoading: false,
    globalsValues: { ...globalDefaults },
    globalsServerOverrides: {},
    globalsBlocked: false,
    globalsLoading: false,
    ownerId: 'home',
    activeServer: 'Cn',
    installedGames: [],
    navCatalogSnapshot: null,
  };

  // Android/Tauri cold boot & WebView reload starts with nativeStorage stores `blocked: true, loading: false`
  // before `projectInterface` / `configPersistenceReady` / `retry()` complete — MUST defer so Rust's
  // live overlay snapshot is NOT overwritten with `{ presets: [], context: null }`.
  assert.equal(
    mod.shouldDeferInitialOverlayPublish(
      {
        ...readyDeps,
        projectInterface: null,
        configPersistenceReady: false,
        battleBlocked: true,
        globalsBlocked: true,
      },
      false,
    ),
    true,
  );
  assert.equal(
    mod.shouldDeferInitialOverlayPublish(
      {
        ...readyDeps,
        configPersistenceReady: false,
        battleBlocked: true,
        globalsBlocked: true,
      },
      false,
    ),
    true,
  );
  assert.equal(
    mod.shouldDeferInitialOverlayPublish(
      { ...readyDeps, battleBlocked: true, battleLoading: true },
      false,
    ),
    true,
  );
  assert.equal(
    mod.shouldDeferInitialOverlayPublish(
      { ...readyDeps, globalsBlocked: true, globalsLoading: true },
      false,
    ),
    true,
  );

  // Security invariant: once projectInterface + configPersistenceReady settled and retry() finished
  // loading, a genuinely blocked/corrupt store MUST NOT defer so stale Rust snapshots invalidate immediately.
  assert.equal(
    mod.shouldDeferInitialOverlayPublish(
      { ...readyDeps, battleBlocked: true, battleLoading: false },
      false,
    ),
    false,
  );
  assert.equal(
    mod.shouldDeferInitialOverlayPublish(
      { ...readyDeps, globalsBlocked: true, globalsLoading: false },
      false,
    ),
    false,
  );

  // Ready hydrated stores publish immediately.
  assert.equal(mod.shouldDeferInitialOverlayPublish(readyDeps, false), false);

  // Once published at least once, subsequent updates never defer.
  assert.equal(
    mod.shouldDeferInitialOverlayPublish(
      { ...readyDeps, projectInterface: null, configPersistenceReady: false },
      true,
    ),
    false,
  );
});
