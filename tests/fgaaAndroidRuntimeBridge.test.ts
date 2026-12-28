import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAutomationResourceUpdate,
  exportAndroidDiagnostics,
  fetchAndroidComponentVersions,
  fetchScreensaverStatus,
  fetchTapTelemetryStatus,
  fetchVirtualCaptureDiagnostics,
  fetchWebViewReclaimStatus,
  repairAutomationResources,
  resetTapTelemetry,
  rollbackAutomationResources,
  setTapTimingExperiment,
  setWebViewReclaimBlocked,
  setWebViewReclaimEnabled,
  startScreensaver,
  stopScreensaver,
  type AndroidBridgeRuntime,
} from '../src/fgaa/androidRuntimeBridge.ts';

function mockAndroid(responses: Record<string, unknown>) {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const runtime: AndroidBridgeRuntime = {
    isAndroid: () => true,
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (!(command in responses)) throw new Error(`unexpected command: ${command}`);
      return responses[command];
    },
  };
  return { runtime, calls };
}

test('bridge invokes all 11 Android M2/M5 commands with exact Tauri v2 camelCase keys and decodes responses', async () => {
  const { runtime, calls } = mockAndroid({
    fgaa_android_virtual_capture_status: {
      active: true,
      display_id: 9,
      width: 1280,
      height: 720,
      orientation: 1,
      focusMode: 'COMPATIBLE',
      healthState: 'HEALTHY_ACTIVE',
      frameAgeMs: 95,
    },
    fgaa_android_virtual_status: {
      display: {
        displayId: 9,
        requestedFocusMode: 'REQUESTED',
        focusMode: 'COMPATIBLE',
        focusModeReason: 'security_exception',
        focusModeRetried: true,
      },
    },
    fgaa_android_tap_telemetry_status: { activeTimingMode: 'BASELINE', sampleCount: 0 },
    fgaa_android_set_tap_timing_experiment: { activeTimingMode: 'FPS_AWARE_SHORT_TAP' },
    fgaa_android_reset_tap_telemetry: { activeTimingMode: 'BASELINE', sampleCount: 0 },
    fgaa_android_screensaver_status: {
      active: false,
      canActivate: true,
      uiPreviewPaused: false,
      nativeCaptureUninterrupted: true,
      blackOverlayVisible: false,
      currentBrightness: null,
      lastExitReason: 'NONE',
      refreshPreviewRequested: false,
    },
    fgaa_android_screensaver_start: {
      active: true,
      canActivate: true,
      uiPreviewPaused: true,
      nativeCaptureUninterrupted: true,
      blackOverlayVisible: true,
      currentBrightness: 0.01,
      lastExitReason: 'NONE',
      refreshPreviewRequested: false,
    },
    fgaa_android_screensaver_stop: {
      active: false,
      canActivate: true,
      uiPreviewPaused: false,
      nativeCaptureUninterrupted: true,
      blackOverlayVisible: false,
      currentBrightness: 0.5,
      lastExitReason: 'USER_WAKE',
      refreshPreviewRequested: true,
    },
    fgaa_android_export_diagnostics: {
      protocol: 1,
      kind: 'fgaa_android_diagnostics',
      exportedAtWallMs: 1793000000000,
      app: { versionName: '0.1.0', versionCode: 10, resourceVersion: '2026.12.19' },
      runtime: {
        abi: 'arm64-v8a',
        androidSdkInt: 36,
        androidRelease: '16',
        authorizationMode: 'shizuku',
        focusMode: 'COMPATIBLE',
        requestedFocusMode: 'REQUESTED',
        focusModeReason: 'security_exception',
      },
      capture: {
        displayId: 9,
        width: 1280,
        height: 720,
        orientation: 1,
        lastFrameAtMs: 1234,
        lastFrameWallMs: 1793000000000,
        frameAgeMs: 95,
        healthState: 'HEALTHY_ACTIVE',
        recoveryAction: 'NONE',
        gameTaskState: 'ON_VIRTUAL_DISPLAY',
      },
      task: { phase: 'idle', stopReason: '' },
      screensaver: { active: false },
      tapTelemetry: { sampleCount: 5 },
      screenshotIncluded: true,
      screenshot: { width: 1280, height: 720, mimeType: 'image/png', byteLength: 1024, sha256: 'ab'.repeat(32) },
      metadata: {},
      redactionPolicy: 'excludes_tokens_credentials_and_config_libraries',
    },
    fgaa_android_component_versions: {
      apkVersion: '0.1.0',
      abi: 'arm64-v8a',
      signingFingerprint: 'AA:BB',
      maaRuntimeVersion: '5.10.0',
      automationResourceVersion: '2026.12.19',
      chaldeaDataVersion: '1793000000',
    },
    fgaa_android_repair_automation_resources: { ok: true, activeVersion: '2026.12.19' },
    fgaa_android_rollback_automation_resources: { ok: true, activeVersion: '2026.12.18' },
    fgaa_android_check_automation_resource_update: {
      status: 'update_available',
      shouldNotifyUser: true,
      selectedCandidate: { version: '2026.12.20' },
    },
  });

  const cap = await fetchVirtualCaptureDiagnostics(runtime);
  assert.equal(cap.displayId, 9);
  assert.equal(cap.focusBadge.showCompatibleFirstTapHint, true);

  const tele = await fetchTapTelemetryStatus(runtime);
  assert.equal(tele.mode, 'BASELINE');
  const setRes = await setTapTimingExperiment('FPS_AWARE_SHORT_TAP', runtime);
  assert.equal(setRes.mode, 'FPS_AWARE_SHORT_TAP');
  assert.deepEqual(
    calls.find((c) => c.command === 'fgaa_android_set_tap_timing_experiment')?.args,
    { mode: 'FPS_AWARE_SHORT_TAP' },
  );
  await resetTapTelemetry(runtime);

  const ss0 = await fetchScreensaverStatus(runtime);
  assert.equal(ss0.canActivate, true);
  const ss1 = await startScreensaver(runtime);
  assert.equal(ss1.active, true);
  const ss2 = await stopScreensaver(runtime);
  assert.equal(ss2.lastExitReason, 'USER_WAKE');

  const diag = await exportAndroidDiagnostics(
    {
      includeScreenshot: true,
      resourceVersion: '2026.12.19',
      taskPhase: 'idle',
      stopReason: '',
    },
    runtime,
  );
  assert.equal(diag.kind, 'ready');
  if (diag.kind !== 'ready') throw new Error('unreachable');
  assert.equal(diag.value.sanitizationVerified, true);
  assert.deepEqual(
    calls.find((c) => c.command === 'fgaa_android_export_diagnostics')?.args,
    {
      includeScreenshot: true,
      resourceVersion: '2026.12.19',
      taskPhase: 'idle',
      stopReason: '',
    },
  );

  const ver = await fetchAndroidComponentVersions(runtime);
  assert.equal(ver.automationResourceVersion, '2026.12.19');

  const repair = await repairAutomationResources('/data/local/tmp/bundle.zip', { taskRunning: false }, runtime);
  assert.equal(repair.ok, true);
  assert.deepEqual(
    calls.find((c) => c.command === 'fgaa_android_repair_automation_resources')?.args,
    { bundlePath: '/data/local/tmp/bundle.zip' },
  );

  const rollback = await rollbackAutomationResources({ taskRunning: false }, runtime);
  assert.equal(rollback.ok, true);

  const update = await checkAutomationResourceUpdate(
    {
      manual: true,
      updateSourceUrl: 'https://example.invalid/manifest.json',
      chaldeaDataVersion: '1793000000',
      maaRuntimeVersion: '5.10.0',
    },
    runtime,
  );
  assert.equal(update.status, 'update_available');
  assert.equal(update.candidateVersion, '2026.12.20');
  assert.deepEqual(
    calls.find((c) => c.command === 'fgaa_android_check_automation_resource_update')?.args,
    {
      manual: true,
      updateSourceUrl: 'https://example.invalid/manifest.json',
      chaldeaDataVersion: '1793000000',
      maaRuntimeVersion: '5.10.0',
    },
  );
});

test('bridge degrades gracefully on desktop hosts and blocks repair/rollback while task is running', async () => {
  let invokeCalled = false;
  const desktop: AndroidBridgeRuntime = {
    isAndroid: () => false,
    invoke: async () => {
      invokeCalled = true;
      throw new Error('must not call native on desktop');
    },
  };

  assert.equal((await fetchVirtualCaptureDiagnostics(desktop)).available, false);
  assert.equal((await fetchTapTelemetryStatus(desktop)).supported, false);
  assert.equal((await fetchScreensaverStatus(desktop)).available, false);
  assert.equal((await exportAndroidDiagnostics({}, desktop)).kind, 'absent');
  assert.equal((await fetchAndroidComponentVersions(desktop)).available, false);
  assert.equal((await checkAutomationResourceUpdate({ manual: false }, desktop)).status, 'unknown');
  assert.equal((await repairAutomationResources('/tmp/a.zip', {}, desktop)).blockedReason, 'not_android_host');
  assert.equal(invokeCalled, false);

  // On Android while task is running: repair & rollback block BEFORE invoking native!
  const { runtime, calls } = mockAndroid({});
  const blockedRepair = await repairAutomationResources('/tmp/a.zip', { taskRunning: true }, runtime);
  assert.equal(blockedRepair.ok, false);
  assert.equal(blockedRepair.blockedReason, 'task_running_repair_blocked');
  const blockedRollback = await rollbackAutomationResources({ taskRunning: true }, runtime);
  assert.equal(blockedRollback.ok, false);
  assert.equal(blockedRollback.blockedReason, 'task_running_repair_blocked');
  assert.equal(calls.length, 0);

  // Native blocked response carrying Kotlin ResourceRepairResult.Blocked { status: 'blocked', code } is surfaced cleanly.
  const nativeBlocked = mockAndroid({
    fgaa_android_repair_automation_resources: {
      status: 'blocked',
      code: 'task_running_repair_blocked',
      message: 'Stop the running automation task',
    },
  });
  const nativeBlockedRes = await repairAutomationResources('/tmp/a.zip', { taskRunning: false }, nativeBlocked.runtime);
  assert.equal(nativeBlockedRes.ok, false);
  assert.equal(nativeBlockedRes.blockedReason, 'task_running_repair_blocked');

  await assert.rejects(() => setTapTimingExperiment('INVALID' as never, runtime));
  await assert.rejects(() => repairAutomationResources('   ', {}, runtime));
});

test('Item 6 WebView reclaim bridge invokes exact Android commands and degrades gracefully on desktop', async () => {
  const { runtime, calls } = mockAndroid({
    fgaa_android_webview_reclaim_status: {
      enabled: true,
      blocked: false,
      reason: '',
      reclaimed: false,
      mode: 'none',
      reclaimCount: 2,
      restoredFromReclaim: true,
      delayMs: 60000,
    },
    fgaa_android_set_webview_reclaim_enabled: {
      enabled: false,
      blocked: false,
      reason: '',
      reclaimed: false,
      mode: 'none',
      reclaimCount: 2,
      restoredFromReclaim: false,
      delayMs: 60000,
    },
    fgaa_android_set_webview_reclaim_blocked: {
      enabled: true,
      blocked: true,
      reason: 'battle_editor_dirty',
      reclaimed: false,
      mode: 'none',
      reclaimCount: 2,
      restoredFromReclaim: false,
      delayMs: 60000,
    },
  });

  const status = await fetchWebViewReclaimStatus(runtime);
  assert.equal(status.available, true);
  assert.equal(status.enabled, true);
  assert.equal(status.reclaimCount, 2);
  assert.equal(status.restoredFromReclaim, true);
  assert.equal(status.delayMs, 60000);

  const disabled = await setWebViewReclaimEnabled(false, runtime);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(
    calls.find((c) => c.command === 'fgaa_android_set_webview_reclaim_enabled')?.args,
    { enabled: false },
  );

  const blocked = await setWebViewReclaimBlocked(true, 'battle_editor_dirty', runtime);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, 'battle_editor_dirty');
  assert.deepEqual(
    calls.find((c) => c.command === 'fgaa_android_set_webview_reclaim_blocked')?.args,
    { blocked: true, reason: 'battle_editor_dirty' },
  );

  // Unblocking with empty reason omits `reason` from payload cleanly.
  await setWebViewReclaimBlocked(false, '', runtime);
  const unblockCall = calls
    .filter((c) => c.command === 'fgaa_android_set_webview_reclaim_blocked')
    .at(-1);
  assert.deepEqual(unblockCall?.args, { blocked: false });

  // Desktop degrades safely with default enabled=true and zero native calls.
  let desktopCalled = false;
  const desktop: AndroidBridgeRuntime = {
    isAndroid: () => false,
    invoke: async () => {
      desktopCalled = true;
      return {};
    },
  };
  const desktopStatus = await fetchWebViewReclaimStatus(desktop);
  assert.equal(desktopStatus.available, false);
  assert.equal(desktopStatus.enabled, true);
  assert.equal((await setWebViewReclaimEnabled(false, desktop)).available, false);
  assert.equal((await setWebViewReclaimBlocked(true, 'dirty', desktop)).available, false);
  assert.equal(desktopCalled, false);
});
