import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resolveAndroidSmartStartState,
  type AndroidSmartStartInput,
} from '../../src/fgaa/androidSmartStart';
import { coreUiZhCN } from '../../src/fgaa/locales/zh-CN/coreUi';
import { coreUiZhTW } from '../../src/fgaa/locales/zh-TW/coreUi';
import { coreUiEnUS } from '../../src/fgaa/locales/en-US/coreUi';
import { coreUiJaJP } from '../../src/fgaa/locales/ja-JP/coreUi';
import { coreUiKoKR } from '../../src/fgaa/locales/ko-KR/coreUi';

const baseInput: AndroidSmartStartInput = {
  isRunning: false,
  isStarting: false,
  isStopping: false,
  canRunTasks: false,
  enabledTaskCount: 0,
  source: 'local',
  activeBackend: 'NONE',
  connected: false,
  connectionBusy: false,
  activeStep: null,
  permissionsReady: true,
  hasConnectionError: false,
};

test('Android smart start: local & virtual empty-queue states never disable primary button', () => {
  const startOverlay = resolveAndroidSmartStartState({ ...baseInput, source: 'local' });
  assert.equal(startOverlay.kind, 'start_overlay');
  assert.equal(startOverlay.disabled, false);
  assert.equal(startOverlay.labelKey, 'androidSmartStart.startOverlay');

  const guideOverlay = resolveAndroidSmartStartState({
    ...baseInput,
    source: 'local',
    permissionsReady: false,
  });
  assert.equal(guideOverlay.kind, 'guide_overlay');
  assert.equal(guideOverlay.disabled, false);

  const startVirtual = resolveAndroidSmartStartState({ ...baseInput, source: 'virtual' });
  assert.equal(startVirtual.kind, 'start_virtual');
  assert.equal(startVirtual.disabled, false);

  const guideVirtual = resolveAndroidSmartStartState({
    ...baseInput,
    source: 'virtual',
    hasConnectionError: true,
  });
  assert.equal(guideVirtual.kind, 'guide_virtual');
  assert.equal(guideVirtual.disabled, false);

  // Connected standby with no enabled tasks opens Quick Run & Controls sheet
  const quickRunLocal = resolveAndroidSmartStartState({
    ...baseInput,
    source: 'local',
    connected: true,
    activeBackend: 'LOCAL_SHIZUKU',
  });
  assert.equal(quickRunLocal.kind, 'quick_run_sheet');
  assert.equal(quickRunLocal.disabled, false);

  const quickRunVirtual = resolveAndroidSmartStartState({
    ...baseInput,
    source: 'virtual',
    connected: true,
    activeBackend: 'VIRTUAL_SHIZUKU',
  });
  assert.equal(quickRunVirtual.kind, 'quick_run_sheet');
  assert.equal(quickRunVirtual.disabled, false);
});

test('Android smart start: enabled tasks connect-and-run, guide-and-run, or run directly', () => {
  const connectAndRun = resolveAndroidSmartStartState({
    ...baseInput,
    canRunTasks: true,
    enabledTaskCount: 2,
    connected: false,
    permissionsReady: true,
  });
  assert.equal(connectAndRun.kind, 'connect_and_run');
  assert.equal(connectAndRun.disabled, false);

  const guideAndRun = resolveAndroidSmartStartState({
    ...baseInput,
    canRunTasks: true,
    enabledTaskCount: 1,
    connected: false,
    permissionsReady: false,
  });
  assert.equal(guideAndRun.kind, 'guide_and_run');
  assert.equal(guideAndRun.disabled, false);

  const runDirect = resolveAndroidSmartStartState({
    ...baseInput,
    canRunTasks: true,
    enabledTaskCount: 1,
    connected: true,
    activeBackend: 'LOCAL_SHIZUKU',
  });
  assert.equal(runDirect.kind, 'run_tasks');
  assert.equal(runDirect.disabled, false);
});

test('Android smart start: running, stopping, and busy transitions expose live view & stop controls', () => {
  const running = resolveAndroidSmartStartState({
    ...baseInput,
    isRunning: true,
    connected: true,
  });
  assert.equal(running.kind, 'running');
  assert.equal(running.tone, 'error');
  assert.equal(running.disabled, false);
  assert.equal(running.showLiveViewShortcut, true);

  const stopping = resolveAndroidSmartStartState({
    ...baseInput,
    isRunning: true,
    isStopping: true,
  });
  assert.equal(stopping.kind, 'stopping');
  assert.equal(stopping.disabled, true);
  assert.equal(stopping.showLiveViewShortcut, true);

  const disconnecting = resolveAndroidSmartStartState({
    ...baseInput,
    connectionBusy: true,
    activeStep: 'disconnecting',
  });
  assert.equal(disconnecting.kind, 'starting');
  assert.equal(disconnecting.labelKey, 'androidSmartStart.disconnecting');
  assert.equal(disconnecting.disabled, true);
});

test('Android smart start: 5-locale coreUi parity with non-empty strings', () => {
  const baseKeys = Object.keys(coreUiZhCN.androidSmartStart).sort();
  assert.ok(baseKeys.length >= 20);
  for (const [locale, mod] of [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const) {
    const keys = Object.keys(mod.androidSmartStart).sort();
    assert.deepEqual(keys, baseKeys, `${locale} androidSmartStart keys mismatch`);
    for (const k of keys) {
      const val = mod.androidSmartStart[k as keyof typeof mod.androidSmartStart];
      assert.equal(typeof val, 'string');
      assert.ok(val.trim().length > 0, `${locale}.androidSmartStart.${k} is empty`);
    }
  }
});
