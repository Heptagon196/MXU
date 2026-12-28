import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VIRTUAL_DISPLAY_RESOLUTION,
  INITIAL_ANDROID_CONNECTION_MEMORY,
  ROTATION_SETTLE_GRACE_MS,
  ROTATION_SETTLE_RETRY_MS,
  androidControllerConfig,
  chooseDefaultLocalBackend,
  classifyAndroidConnectionError,
  getLocalShizukuStatus,
  getOverlayPermissionStatus,
  grantOverlayViaShizuku,
  isLocalAccessibilityReady,
  isLocalShizukuReady,
  isVirtualCaptureReady,
  openOverlaySettings,
  openShizukuApp,
  orchestrateLocalAccessibilityConnect,
  orchestrateLocalShizukuConnect,
  orchestrateVirtualShizukuConnect,
  prewarmAndroidInstanceResource,
  reconcileAndroidConnectionPoll,
  resolveActiveAndroidBackend,
  startLocalShizuku,
  stopLocalShizuku,
  type AndroidConnectionInvoker,
  type AndroidOrchestrationStep,
  type LocalShizukuStatus,
  type NativeCapture,
  type NativeInput,
  type ShizukuAccess,
  type VirtualCapture,
} from '../src/fgaa/androidConnection.ts';
import zhCN from '../src/i18n/locales/fgaa-zh-CN.ts';
import enUS from '../src/i18n/locales/fgaa-en-US.ts';
import zhTW from '../src/i18n/locales/fgaa-zh-TW.ts';
import jaJP from '../src/i18n/locales/fgaa-ja-JP.ts';
import koKR from '../src/i18n/locales/fgaa-ko-KR.ts';
import { coreUiZhCN } from '../src/fgaa/locales/zh-CN/coreUi.ts';
import { coreUiEnUS } from '../src/fgaa/locales/en-US/coreUi.ts';
import { coreUiZhTW } from '../src/fgaa/locales/zh-TW/coreUi.ts';
import { coreUiJaJP } from '../src/fgaa/locales/ja-JP/coreUi.ts';
import { coreUiKoKR } from '../src/fgaa/locales/ko-KR/coreUi.ts';

const noopDelay = async () => {};

function inactiveVirtual(): VirtualCapture {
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
}

function inactiveLocalShizuku(): LocalShizukuStatus {
  return {
    active: false,
    starting: false,
    draining: false,
    session: -1,
    display_id: 0,
    width: 0,
    height: 0,
    rotation: 0,
    captureTier: 'NONE',
    overlayHostType: 'NONE',
    overlayGranted: false,
    overlayShowing: false,
    foregroundAppGuardState: 'DISABLED',
    foregroundAppGuardEnabled: true,
    screenInteractive: true,
    error: '',
  };
}

function readyLocalShizuku(overrides: Partial<LocalShizukuStatus> = {}): LocalShizukuStatus {
  return {
    ...inactiveLocalShizuku(),
    active: true,
    session: 11,
    display_id: 0,
    width: 1920,
    height: 1080,
    rotation: 1,
    captureTier: 'MIRROR_SURFACE',
    overlayHostType: 'APPLICATION_OVERLAY',
    overlayGranted: true,
    overlayShowing: true,
    foregroundAppGuardState: 'MATCHED',
    ...overrides,
  };
}

function createMockInvoker(
  handler: (command: string, args?: Record<string, unknown>) => unknown,
) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const call: AndroidConnectionInvoker = async <T = unknown>(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<T> => {
    calls.push({ command, args });
    return (await handler(command, args)) as T;
  };
  return { call, calls };
}

test('androidControllerConfig resolves producers in strict order: Virtual -> LocalShizuku -> LocalAccessibility', async () => {
  // 1. VirtualNativeCapture wins even when LocalShizuku and LocalAccessibility are also ready.
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_virtual_capture_status') {
        return {
          ...inactiveVirtual(),
          active: true,
          session: 42,
          display_id: 7,
          width: 1280,
          height: 720,
        };
      }
      throw new Error(`Should not query lower-priority command ${command}`);
    });
    const config = await androidControllerConfig(720, call);
    assert.deepEqual(config, {
      type: 'AndroidNative',
      capture_session: 42,
      display_short_side: 720,
    });
    assert.deepEqual(
      calls.map((c) => c.command),
      ['fgaa_android_virtual_capture_status'],
    );
  }

  // 2. LocalShizukuCapture wins when virtual is inactive, WITHOUT requiring AccessibilityService.
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_virtual_capture_status') return inactiveVirtual();
      if (command === 'fgaa_android_local_shizuku_status') return readyLocalShizuku({ session: 19 });
      throw new Error(`Should not query accessibility command ${command}`);
    });
    const config = await androidControllerConfig(720, call);
    assert.deepEqual(config, {
      type: 'AndroidNative',
      capture_session: 19,
      display_short_side: 720,
    });
    assert.deepEqual(
      calls.map((c) => c.command),
      ['fgaa_android_virtual_capture_status', 'fgaa_android_local_shizuku_status'],
    );
  }

  // 3. Falls back to LocalCaptureService + LocalInputService when LocalShizuku is inactive/starting/draining.
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_virtual_capture_status') return inactiveVirtual();
      if (command === 'fgaa_android_local_shizuku_status') {
        return readyLocalShizuku({ draining: true });
      }
      if (command === 'fgaa_android_capture_status') {
        return { active: true, requesting: false, session: 5, width: 1920, height: 1080 };
      }
      if (command === 'fgaa_android_input_status') {
        return { enabled: true };
      }
      throw new Error(`Unexpected command ${command}`);
    });
    const config = await androidControllerConfig(undefined, call);
    assert.deepEqual(config, {
      type: 'AndroidNative',
      capture_session: 5,
      display_short_side: undefined,
    });
    assert.equal(calls[0].command, 'fgaa_android_virtual_capture_status');
    assert.equal(calls[1].command, 'fgaa_android_local_shizuku_status');
  }

  // 4. Gracefully falls through to LocalAccessibility when fgaa_android_local_shizuku_status throws.
  {
    const { call } = createMockInvoker((command) => {
      if (command === 'fgaa_android_virtual_capture_status') return inactiveVirtual();
      if (command === 'fgaa_android_local_shizuku_status') throw new Error('command absent');
      if (command === 'fgaa_android_capture_status') {
        return { active: true, requesting: false, session: 8, width: 1600, height: 900 };
      }
      if (command === 'fgaa_android_input_status') return { enabled: true };
      throw new Error(`Unexpected command ${command}`);
    });
    const config = await androidControllerConfig(720, call);
    assert.deepEqual(config, {
      type: 'AndroidNative',
      capture_session: 8,
      display_short_side: 720,
    });
  }

  // 5. Rejects cleanly with inputRequired / inputBusy / captureRequired when no producer is ready.
  {
    const { call } = createMockInvoker((command) => {
      if (command === 'fgaa_android_virtual_capture_status') return inactiveVirtual();
      if (command === 'fgaa_android_local_shizuku_status') return inactiveLocalShizuku();
      if (command === 'fgaa_android_capture_status') {
        return { active: false, requesting: false, session: -1, width: 0, height: 0 };
      }
      if (command === 'fgaa_android_input_status') return { enabled: false };
      throw new Error(`Unexpected ${command}`);
    });
    await assert.rejects(() => androidControllerConfig(720, call), /inputRequired/);
  }
});

test('IPC wrapper helpers invoke exact shared contract commands and payload keys', async () => {
  const { call, calls } = createMockInvoker((command) => {
    if (command === 'fgaa_android_local_shizuku_status') return readyLocalShizuku();
    if (command === 'fgaa_android_local_shizuku_start') return readyLocalShizuku({ captureTier: 'SYSTEM_SCREEN_CAPTURE' });
    if (command === 'fgaa_android_local_shizuku_stop') return inactiveLocalShizuku();
    if (command === 'fgaa_android_overlay_permission_status') {
      return { granted: true, hostType: 'APPLICATION_OVERLAY', showing: true };
    }
    if (command === 'fgaa_android_open_overlay_settings') {
      return { opened: true, granted: false };
    }
    if (command === 'fgaa_android_grant_overlay_via_shizuku') {
      return { granted: false, fallbackRequired: true, error: 'ROM blocked' };
    }
    throw new Error(`Unexpected ${command}`);
  });

  const status = await getLocalShizukuStatus(call);
  assert.equal(status.captureTier, 'MIRROR_SURFACE');

  const started = await startLocalShizuku(
    { preferredTier: 0, foregroundAppGuardEnabled: true, targetPackage: 'com.bilibili.fatego' },
    call,
  );
  assert.equal(started.captureTier, 'SYSTEM_SCREEN_CAPTURE');
  assert.deepEqual(calls[1], {
    command: 'fgaa_android_local_shizuku_start',
    args: { preferredTier: 0, foregroundAppGuardEnabled: true, targetPackage: 'com.bilibili.fatego' },
  });

  const stopped = await stopLocalShizuku(call);
  assert.equal(stopped.active, false);

  const overlay = await getOverlayPermissionStatus(call);
  assert.deepEqual(overlay, { granted: true, hostType: 'APPLICATION_OVERLAY', showing: true });

  const opened = await openOverlaySettings(call);
  assert.deepEqual(opened, { opened: true, granted: false });

  const granted = await grantOverlayViaShizuku(call);
  assert.deepEqual(granted, { granted: false, fallbackRequired: true, error: 'ROM blocked' });
});

test('smart default backend selection & readiness helpers', () => {
  const usable: ShizukuAccess = {
    available: true,
    supported: true,
    granted: false,
    requesting: false,
    canRequest: true,
  };
  const unavailable: ShizukuAccess = {
    available: false,
    supported: false,
    granted: false,
    requesting: false,
    canRequest: false,
  };

  assert.equal(chooseDefaultLocalBackend(usable, null), 'shizuku');
  assert.equal(chooseDefaultLocalBackend(usable, 'shizuku'), 'shizuku');
  assert.equal(chooseDefaultLocalBackend(unavailable, null), 'accessibility');
  assert.equal(chooseDefaultLocalBackend(usable, 'accessibility'), 'accessibility');
  assert.equal(chooseDefaultLocalBackend(unavailable, 'shizuku'), 'accessibility');
  assert.equal(chooseDefaultLocalBackend(null, 'shizuku'), 'accessibility');

  assert.equal(isLocalShizukuReady(readyLocalShizuku()), true);
  assert.equal(isLocalShizukuReady(readyLocalShizuku({ awaitingFreshFrame: false })), true);
  assert.equal(isLocalShizukuReady(readyLocalShizuku({ awaitingFreshFrame: true })), false);
  assert.equal(isLocalShizukuReady(readyLocalShizuku({ display_id: 2 })), false);
  assert.equal(isLocalShizukuReady(readyLocalShizuku({ starting: true })), false);
  assert.equal(isVirtualCaptureReady({ ...inactiveVirtual(), active: true, session: 1, display_id: 4, width: 1280, height: 720 }), true);
  assert.equal(isVirtualCaptureReady({ ...inactiveVirtual(), active: true, session: 1, display_id: 0, width: 1280, height: 720 }), false);
  assert.equal(
    isLocalAccessibilityReady(
      { active: true, requesting: false, session: 2, width: 1920, height: 1080 },
      { enabled: true },
    ),
    true,
  );
  assert.equal(
    resolveActiveAndroidBackend({
      virtual: inactiveVirtual(),
      localShizuku: readyLocalShizuku(),
      capture: { active: false, requesting: false, session: -1, width: 0, height: 0 },
    }),
    'LOCAL_SHIZUKU',
  );
});

test('orchestrateLocalShizukuConnect succeeds after waiting for first frame and cleans up on failure', async () => {
  // Happy path: starts in `starting: true` then transitions to active with frame dimensions.
  {
    let poll = 0;
    const steps: AndroidOrchestrationStep[] = [];
    let maaConnected = false;
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_local_shizuku_status') {
        if (poll === 0) {
          poll++;
          return inactiveLocalShizuku();
        }
        poll++;
        return poll >= 3 ? readyLocalShizuku() : { ...inactiveLocalShizuku(), starting: true };
      }
      if (command === 'fgaa_android_local_shizuku_start') {
        return { ...inactiveLocalShizuku(), starting: true };
      }
      throw new Error(`Unexpected ${command}`);
    });

    const result = await orchestrateLocalShizukuConnect({
      startArgs: { preferredTier: 0, foregroundAppGuardEnabled: true, targetPackage: 'com.bilibili.fatego' },
      connectMaa: async () => {
        maaConnected = true;
      },
      options: { call, delay: noopDelay, onStep: (step) => steps.push(step), maxPollAttempts: 5 },
    });

    assert.equal(maaConnected, true);
    assert.equal(result.active, true);
    assert.deepEqual(steps, ['connectingShizuku', 'waitingFrame', 'connectingMaa']);
    assert.equal(
      calls.some((c) => c.command === 'fgaa_android_local_shizuku_stop'),
      false,
    );
  }

  // Mid-way failure during Maa connect must invoke fgaa_android_local_shizuku_stop cleanup!
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_local_shizuku_status') return inactiveLocalShizuku();
      if (command === 'fgaa_android_local_shizuku_start') return readyLocalShizuku();
      if (command === 'fgaa_android_local_shizuku_stop') return inactiveLocalShizuku();
      throw new Error(`Unexpected ${command}`);
    });

    await assert.rejects(
      () =>
        orchestrateLocalShizukuConnect({
          connectMaa: async () => {
            throw new Error('MAA_BIND_FAILED');
          },
          options: { call, delay: noopDelay },
        }),
      /MAA_BIND_FAILED/,
    );
    assert.equal(
      calls.filter((c) => c.command === 'fgaa_android_local_shizuku_stop').length,
      1,
    );
  }

  // Timeout waiting for first frame must also clean up!
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_local_shizuku_status') {
        return { ...inactiveLocalShizuku(), starting: true };
      }
      if (command === 'fgaa_android_local_shizuku_start') {
        return { ...inactiveLocalShizuku(), starting: true };
      }
      if (command === 'fgaa_android_local_shizuku_stop') return inactiveLocalShizuku();
      throw new Error(`Unexpected ${command}`);
    });

    await assert.rejects(
      () =>
        orchestrateLocalShizukuConnect({
          connectMaa: async () => {},
          options: { call, delay: noopDelay, maxPollAttempts: 3 },
        }),
      /LOCAL_SHIZUKU_FRAME_TIMEOUT/,
    );
    assert.equal(
      calls.filter((c) => c.command === 'fgaa_android_local_shizuku_stop').length,
      1,
    );
  }
});

test('orchestrateLocalAccessibilityConnect opens settings when disabled, auto-connects after consent, and cleans up on failure', async () => {
  // 1. Accessibility disabled -> opens settings without starting capture
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_input_settings') return {};
      throw new Error(`Unexpected ${command}`);
    });
    const res = await orchestrateLocalAccessibilityConnect({
      input: { enabled: false },
      capture: { active: false, requesting: false, session: -1, width: 0, height: 0 },
      connectMaa: async () => {
        throw new Error('Must not connect Maa');
      },
      options: { call, delay: noopDelay },
    });
    assert.equal(res.openedSettings, true);
    assert.deepEqual(
      calls.map((c) => c.command),
      ['fgaa_android_input_settings'],
    );
  }

  // 2. Happy path: startCapture -> requesting -> active frame -> auto connectMaa
  {
    let poll = 0;
    const steps: AndroidOrchestrationStep[] = [];
    let maaConnected = false;
    const { call } = createMockInvoker((command) => {
      if (command === 'fgaa_android_capture_start') return {};
      if (command === 'fgaa_android_capture_status') {
        poll++;
        if (poll === 1) {
          return { active: false, requesting: true, session: -1, width: 0, height: 0 };
        }
        if (poll === 2) {
          return { active: true, requesting: false, session: 4, width: 0, height: 0 };
        }
        return { active: true, requesting: false, session: 4, width: 1920, height: 1080 };
      }
      throw new Error(`Unexpected ${command}`);
    });

    const res = await orchestrateLocalAccessibilityConnect({
      input: { enabled: true },
      capture: { active: false, requesting: false, session: -1, width: 0, height: 0 },
      connectMaa: async () => {
        maaConnected = true;
      },
      options: { call, delay: noopDelay, onStep: (s) => steps.push(s), maxPollAttempts: 10 },
    });
    assert.equal(res.openedSettings, false);
    assert.equal(maaConnected, true);
    assert.equal(steps[0], 'requestingCapture');
    assert.equal(steps.includes('waitingFrame'), true);
    assert.equal(steps[steps.length - 1], 'connectingMaa');
  }

  // 3. Cancelled consent -> throws CAPTURE_CONSENT_CANCELLED & calls capture_stop
  {
    let poll = 0;
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_capture_start') return {};
      if (command === 'fgaa_android_capture_stop') return {};
      if (command === 'fgaa_android_capture_status') {
        poll++;
        return poll === 1
          ? { active: false, requesting: true, session: -1, width: 0, height: 0 }
          : { active: false, requesting: false, session: -1, width: 0, height: 0 };
      }
      throw new Error(`Unexpected ${command}`);
    });

    await assert.rejects(
      () =>
        orchestrateLocalAccessibilityConnect({
          input: { enabled: true },
          capture: { active: false, requesting: false, session: -1, width: 0, height: 0 },
          connectMaa: async () => {},
          options: { call, delay: noopDelay, maxPollAttempts: 5 },
        }),
      /CAPTURE_CONSENT_CANCELLED/,
    );
    assert.equal(
      calls.filter((c) => c.command === 'fgaa_android_capture_stop').length,
      1,
    );
  }

  // 4. Mid-way Maa connect failure -> calls capture_stop
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_capture_start') return {};
      if (command === 'fgaa_android_capture_stop') return {};
      if (command === 'fgaa_android_capture_status') {
        return { active: true, requesting: false, session: 6, width: 1920, height: 1080 };
      }
      throw new Error(`Unexpected ${command}`);
    });

    await assert.rejects(
      () =>
        orchestrateLocalAccessibilityConnect({
          input: { enabled: true },
          capture: { active: false, requesting: false, session: -1, width: 0, height: 0 },
          connectMaa: async () => {
            throw new Error('MAA_CONNECT_ERR');
          },
          options: { call, delay: noopDelay },
        }),
      /MAA_CONNECT_ERR/,
    );
    assert.equal(
      calls.filter((c) => c.command === 'fgaa_android_capture_stop').length,
      1,
    );
  }
});

test('orchestrateVirtualShizukuConnect runs full pipeline, forwards compatibleOnly, and cleans up on failure', async () => {
  // Happy path with compatibleOnly enabled
  {
    let framePolls = 0;
    const steps: AndroidOrchestrationStep[] = [];
    let maaConnected = false;
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_virtual_connect') return { connection: 'connected' };
      if (command === 'fgaa_android_virtual_create') {
        return { connection: 'connected', display: { generation: 9, displayId: 33, frames: 0 } };
      }
      if (command === 'fgaa_android_virtual_launch_game') return {};
      if (command === 'fgaa_android_virtual_status') {
        framePolls++;
        return {
          connection: 'connected',
          display: { generation: 9, displayId: 33, frames: framePolls >= 2 ? 3 : 0 },
        };
      }
      if (command === 'fgaa_android_virtual_capture_start') return {};
      throw new Error(`Unexpected ${command}`);
    });

    await orchestrateVirtualShizukuConnect({
      packageName: 'com.aniplex.fategrandorder',
      resolution: '1920x1080',
      compatibleOnly: true,
      connectMaa: async () => {
        maaConnected = true;
      },
      options: { call, delay: noopDelay, onStep: (s) => steps.push(s), maxPollAttempts: 5 },
    });

    assert.equal(maaConnected, true);
    assert.deepEqual(steps, [
      'connectingShizuku',
      'creatingDisplay',
      'launchingGame',
      'waitingFrame',
      'startingStream',
      'connectingMaa',
    ]);
    assert.deepEqual(
      calls.find((c) => c.command === 'fgaa_android_virtual_create')?.args,
      { width: 1920, height: 1080, density: 0, compatibleOnly: true },
    );
    assert.equal(
      calls.some((c) => c.command === 'fgaa_android_virtual_disconnect'),
      false,
    );
  }

  // Mid-way launch failure -> calls virtual_disconnect cleanup
  {
    const { call, calls } = createMockInvoker((command) => {
      if (command === 'fgaa_android_virtual_connect') return { connection: 'connected' };
      if (command === 'fgaa_android_virtual_create') {
        return { connection: 'connected', display: { generation: 4, displayId: 12, frames: 0 } };
      }
      if (command === 'fgaa_android_virtual_launch_game') {
        throw new Error('Launch rejected');
      }
      if (command === 'fgaa_android_virtual_disconnect') return {};
      throw new Error(`Unexpected ${command}`);
    });

    await assert.rejects(
      () =>
        orchestrateVirtualShizukuConnect({
          packageName: 'com.aniplex.fategrandorder',
          resolution: 'auto',
          connectMaa: async () => {},
          options: { call, delay: noopDelay },
        }),
      /Launch rejected/,
    );
    assert.equal(
      calls.filter((c) => c.command === 'fgaa_android_virtual_disconnect').length,
      1,
    );
  }
});

test('classifyAndroidConnectionError maps native errors to localized message keys & repair actions', () => {
  assert.deepEqual(classifyAndroidConnectionError('OVERLAY_FALLBACK_REQUIRED'), {
    messageKey: 'connectionModal.errors.overlayBlocked',
    fallbackText: 'OVERLAY_FALLBACK_REQUIRED',
    repairAction: 'openOverlaySettings',
  });
  assert.equal(
    classifyAndroidConnectionError('Shizuku permission denied').repairAction,
    'requestShizuku',
  );
  assert.equal(
    classifyAndroidConnectionError('Shizuku binder dead').messageKey,
    'connectionModal.errors.shizukuUnavailable',
  );
  assert.equal(
    classifyAndroidConnectionError('FLAG_SECURE display blocked').messageKey,
    'connectionModal.errors.secureScreen',
  );
  assert.equal(
    classifyAndroidConnectionError('SCREEN_LOCKED').messageKey,
    'connectionModal.errors.screenLocked',
  );
  assert.equal(
    classifyAndroidConnectionError('CAPTURE_CONSENT_CANCELLED').messageKey,
    'connectionModal.errors.captureCancelled',
  );
  assert.equal(
    classifyAndroidConnectionError('LOCAL_SHIZUKU_FRAME_TIMEOUT').messageKey,
    'connectionModal.errors.frameTimeout',
  );
  assert.equal(
    classifyAndroidConnectionError('inputRequired').repairAction,
    'openAccessibilitySettings',
  );
});

test('all 5 locale bundles contain identical non-empty connectionBar and connectionModal keys', () => {
  function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
    return Object.entries(obj).flatMap(([key, value]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return collectLeafKeys(value as Record<string, unknown>, path);
      }
      assert.equal(typeof value, 'string', `Expected string at ${path}`);
      assert.ok((value as string).trim().length > 0, `Expected non-empty translation at ${path}`);
      return [path];
    });
  }

  const baseBar = collectLeafKeys(zhCN.connectionBar).sort();
  const baseModal = collectLeafKeys(zhCN.connectionModal).sort();
  const baseVirtual = collectLeafKeys(zhCN.virtualConnection).sort();
  const baseRuntimePanel = collectLeafKeys(coreUiZhCN.androidRuntimePanel).sort();

  for (const [name, locale, coreUi] of [
    ['en-US', enUS, coreUiEnUS],
    ['zh-TW', zhTW, coreUiZhTW],
    ['ja-JP', jaJP, coreUiJaJP],
    ['ko-KR', koKR, coreUiKoKR],
  ] as const) {
    assert.deepEqual(
      collectLeafKeys(locale.connectionBar).sort(),
      baseBar,
      `${name} connectionBar keys must match zh-CN`,
    );
    assert.deepEqual(
      collectLeafKeys(locale.connectionModal).sort(),
      baseModal,
      `${name} connectionModal keys must match zh-CN`,
    );
    assert.deepEqual(
      collectLeafKeys(locale.virtualConnection).sort(),
      baseVirtual,
      `${name} virtualConnection keys must match zh-CN`,
    );
    assert.deepEqual(
      collectLeafKeys(coreUi.androidRuntimePanel).sort(),
      baseRuntimePanel,
      `${name} coreUi.androidRuntimePanel keys must match zh-CN`,
    );
  }
});

test('reconcileAndroidConnectionPoll handles Portrait <-> Landscape rotation without flashing Ready or breaking cold-start disconnect', () => {
  const inactiveCapture: NativeCapture = {
    active: false,
    requesting: false,
    session: -1,
    width: 0,
    height: 0,
  };
  const disabledInput: NativeInput = { enabled: false };

  // 1. Cold-start: localShizuku active & ready, Maa never connected -> stays disconnected (no blind auto-connect).
  {
    const decision = reconcileAndroidConnectionPoll({
      connectionStatus: 'Disconnected',
      virtual: inactiveVirtual(),
      localShizuku: readyLocalShizuku({ session: 17 }),
      capture: inactiveCapture,
      input: disabledInput,
      running: false,
      memory: INITIAL_ANDROID_CONNECTION_MEMORY,
      nowMs: 1_000,
    });
    assert.equal(decision.kind, 'disconnected');
    assert.deepEqual(decision.nextMemory, INITIAL_ANDROID_CONNECTION_MEMORY);
  }

  // 2. Establish Local Shizuku connection on session 1 -> returns connected & remembers session 1.
  const connected1 = reconcileAndroidConnectionPoll({
    connectionStatus: 'Connected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({ session: 1, width: 1080, height: 2400, rotation: 0 }),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: INITIAL_ANDROID_CONNECTION_MEMORY,
    nowMs: 2_000,
  });
  assert.equal(connected1.kind, 'connected');
  assert.deepEqual(connected1.nextMemory, {
    backend: 'LOCAL_SHIZUKU',
    session: 1,
    settlingSinceMs: null,
    attemptedRebindKey: null,
  });

  // 3. Return from Landscape FGO to Portrait FGAA while fresh frame is briefly settling -> holds settling within grace.
  const settling = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({
      session: 3,
      width: 1080,
      height: 2400,
      rotation: 0,
      awaitingFreshFrame: true,
    }),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: connected1.nextMemory,
    nowMs: 5_000,
  });
  assert.equal(settling.kind, 'settling');
  if (settling.kind === 'settling') {
    assert.equal(settling.retryDelayMs, ROTATION_SETTLE_RETRY_MS);
    assert.equal(settling.nextMemory.settlingSinceMs, 5_000);
  }

  // 3b. If settling exceeds grace window without recovering -> cleanly transitions to disconnected.
  const settledExpired = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({ session: 3, awaitingFreshFrame: true }),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: settling.nextMemory,
    nowMs: 5_000 + ROTATION_SETTLE_GRACE_MS,
  });
  assert.equal(settledExpired.kind, 'disconnected');

  // 4. Post-rotation frame arrives on session 3 while Rust hasn't rebound yet -> requests single silent rebind.
  const rebind = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({
      session: 3,
      width: 1080,
      height: 2400,
      rotation: 0,
      awaitingFreshFrame: false,
    }),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: settling.nextMemory,
    nowMs: 5_250,
  });
  assert.equal(rebind.kind, 'rebind');
  if (rebind.kind === 'rebind') {
    assert.equal(rebind.rebindKey, 'LOCAL_SHIZUKU:3');
    assert.equal(rebind.nextMemory.attemptedRebindKey, 'LOCAL_SHIZUKU:3');
  }

  // 4b. If that single rebind failed and next poll still sees Disconnected on session 3 -> no retry loop.
  const afterFailedRebind = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({ session: 3, awaitingFreshFrame: false }),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: rebind.nextMemory,
    nowMs: 5_600,
  });
  assert.equal(afterFailedRebind.kind, 'disconnected');

  // 5. Primary Rust transparent-rebind path: Rust immediately returns Connected on rotated session 3.
  const transparentConnected = reconcileAndroidConnectionPoll({
    connectionStatus: 'Connected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({ session: 3, width: 1080, height: 2400, rotation: 0 }),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: connected1.nextMemory,
    nowMs: 6_000,
  });
  assert.equal(transparentConnected.kind, 'connected');
  assert.equal(transparentConnected.nextMemory.session, 3);
  assert.equal(transparentConnected.nextMemory.settlingSinceMs, null);

  // 6. Local Accessibility path: resize (0x0) settles transiently, then rotated session triggers single rebind.
  const a11yConnected = reconcileAndroidConnectionPoll({
    connectionStatus: 'Connected',
    virtual: inactiveVirtual(),
    localShizuku: inactiveLocalShizuku(),
    capture: { active: true, requesting: false, session: 4, width: 1080, height: 2400 },
    input: { enabled: true },
    running: false,
    memory: INITIAL_ANDROID_CONNECTION_MEMORY,
    nowMs: 10_000,
  });
  assert.equal(a11yConnected.kind, 'connected');

  const a11ySettling = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: inactiveLocalShizuku(),
    capture: { active: true, requesting: false, session: 6, width: 0, height: 0 },
    input: { enabled: true },
    running: false,
    memory: a11yConnected.nextMemory,
    nowMs: 10_500,
  });
  assert.equal(a11ySettling.kind, 'settling');

  const a11yRebind = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: inactiveLocalShizuku(),
    capture: { active: true, requesting: false, session: 6, width: 1080, height: 2400 },
    input: { enabled: true },
    running: false,
    memory: a11ySettling.nextMemory,
    nowMs: 10_750,
  });
  assert.equal(a11yRebind.kind, 'rebind');
  if (a11yRebind.kind === 'rebind') {
    assert.equal(a11yRebind.rebindKey, 'LOCAL_ACCESSIBILITY:6');
  }

  // 7. Capture stopped or task running -> never rebinds.
  const stoppedDecision = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: inactiveLocalShizuku(),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: connected1.nextMemory,
    nowMs: 12_000,
  });
  assert.equal(stoppedDecision.kind, 'disconnected');

  const runningDecision = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({ session: 9 }),
    capture: inactiveCapture,
    input: disabledInput,
    running: true,
    memory: connected1.nextMemory,
    nowMs: 12_000,
  });
  assert.equal(runningDecision.kind, 'disconnected');

  // 8. Same un-rotated session disconnecting without settling -> reports disconnected honestly.
  const sameSessionDrop = reconcileAndroidConnectionPoll({
    connectionStatus: 'Disconnected',
    virtual: inactiveVirtual(),
    localShizuku: readyLocalShizuku({ session: 1 }),
    capture: inactiveCapture,
    input: disabledInput,
    running: false,
    memory: connected1.nextMemory,
    nowMs: 12_000,
  });
  assert.equal(sameSessionDrop.kind, 'disconnected');
});

test('openShizukuApp invokes fgaa_android_open_shizuku_app command (Issue #4)', async () => {
  const { call, calls } = createMockInvoker((command) => {
    if (command === 'fgaa_android_open_shizuku_app') {
      return { opened: true, installed: true };
    }
    throw new Error(`Unexpected ${command}`);
  });
  const result = await openShizukuApp(call);
  assert.deepEqual(result, { opened: true, installed: true });
  assert.equal(calls[0].command, 'fgaa_android_open_shizuku_app');

  // Verify SHIZUKU_NOT_INSTALLED sentinel maps to connectionModal.shizukuNotInstalled
  // instead of being swallowed by the generic shizukuUnavailable matcher.
  assert.deepEqual(classifyAndroidConnectionError('SHIZUKU_NOT_INSTALLED'), {
    messageKey: 'connectionModal.shizukuNotInstalled',
    fallbackText: 'SHIZUKU_NOT_INSTALLED',
    repairAction: null,
  });
});

test('prewarmAndroidInstanceResource skips when already loaded, deduplicates in-flight loads, and never throws (Issue #23)', async () => {
  // 1. Already loaded -> skips loadResource and invokes onLoaded.
  {
    let loadCalls = 0;
    let onLoadedCalls = 0;
    const ok = await prewarmAndroidInstanceResource({
      instanceId: 'inst-warm',
      resourcePaths: ['/bundle/resource'],
      isResourceLoaded: async () => true,
      loadResource: async () => {
        loadCalls += 1;
        return [1];
      },
      onLoaded: () => {
        onLoadedCalls += 1;
      },
    });
    assert.equal(ok, true);
    assert.equal(loadCalls, 0);
    assert.equal(onLoadedCalls, 1);
  }

  // 2. Unloaded -> deduplicates concurrent prewarm calls and waits for resource result.
  {
    let loadCalls = 0;
    let onLoadedCalls = 0;
    let resolveLoad!: (ids: number[]) => void;
    const loadPromise = new Promise<number[]>((resolve) => {
      resolveLoad = resolve;
    });

    const p1 = prewarmAndroidInstanceResource({
      instanceId: 'inst-cold',
      resourcePaths: ['/bundle/resource'],
      isResourceLoaded: async () => false,
      loadResource: () => {
        loadCalls += 1;
        return loadPromise;
      },
      waitForResourceResult: async () => 'succeeded',
      onLoaded: () => {
        onLoadedCalls += 1;
      },
    });
    const p2 = prewarmAndroidInstanceResource({
      instanceId: 'inst-cold',
      resourcePaths: ['/bundle/resource'],
      isResourceLoaded: async () => false,
      loadResource: () => {
        loadCalls += 1;
        return loadPromise;
      },
      waitForResourceResult: async () => 'succeeded',
      onLoaded: () => {
        onLoadedCalls += 1;
      },
    });

    resolveLoad([42]);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(loadCalls, 1);
    assert.equal(onLoadedCalls, 1);
  }

  // 3. Failure in loadResource degrades cleanly to false without throwing.
  {
    const ok = await prewarmAndroidInstanceResource({
      instanceId: 'inst-err',
      resourcePaths: ['/bundle/resource'],
      isResourceLoaded: async () => false,
      loadResource: async () => {
        throw new Error('unmocked');
      },
    });
    assert.equal(ok, false);
  }
});

test('orchestrateVirtualShizukuConnect sends 1280x720 dimensions for default resolution', async () => {
  const { call, calls } = createMockInvoker((command) => {
    if (command === 'fgaa_android_virtual_connect') return { connection: 'connected' };
    if (command === 'fgaa_android_virtual_create') {
      return { connection: 'connected', display: { generation: 2, displayId: 11, frames: 0 } };
    }
    if (command === 'fgaa_android_virtual_launch_game') return {};
    if (command === 'fgaa_android_virtual_status') {
      return { connection: 'connected', display: { generation: 2, displayId: 11, frames: 2 } };
    }
    if (command === 'fgaa_android_virtual_capture_start') return {};
    throw new Error(`Unexpected ${command}`);
  });

  await orchestrateVirtualShizukuConnect({
    packageName: 'com.bilibili.fatego',
    resolution: DEFAULT_VIRTUAL_DISPLAY_RESOLUTION,
    connectMaa: async () => {},
    options: { call, delay: noopDelay, maxPollAttempts: 3 },
  });

  assert.deepEqual(
    calls.find((c) => c.command === 'fgaa_android_virtual_create')?.args,
    { width: 1280, height: 720, density: 0 },
  );
});
