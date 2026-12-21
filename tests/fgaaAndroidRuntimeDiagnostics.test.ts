import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFocusModeBadge,
  canActivateScreensaverUi,
  decodeAndroidDiagnosticsBundle,
  decodeComponentVersions,
  decodeResourceUpdateCheck,
  decodeScreensaverStatus,
  decodeVirtualCaptureDiagnostics,
  evaluateResourceRepairUiState,
  formatFrameAgeMs,
} from '../src/fgaa/androidRuntimeDiagnostics.ts';

test('decodes M1 virtual capture and display diagnostics with exact snake_case/camelCase keys and compatible-mode first-tap hint', () => {
  const vm = decodeVirtualCaptureDiagnostics(
    {
      active: true,
      requesting: false,
      draining: false,
      session: 7,
      display_id: 12,
      width: 1280,
      height: 720,
      orientation: 1,
      awaitingFreshFrame: false,
      focusMode: 'COMPATIBLE',
      gameTaskState: 'ON_VIRTUAL_DISPLAY',
      healthState: 'HEALTHY_ACTIVE',
      recoveryAction: 'NONE',
      lastFrameAtMs: 55000,
      lastFrameWallMs: 1793000000000,
      frameAgeMs: 120,
      error: '',
    },
    {
      displayId: 12,
      requestedFocusMode: 'REQUESTED',
      focusMode: 'COMPATIBLE',
      focusModeReason: 'permission_downgrade',
      focusModeRetried: true,
    },
  );
  assert.equal(vm.available, true);
  assert.equal(vm.displayId, 12);
  assert.equal(vm.focusBadge.mode, 'COMPATIBLE');
  assert.equal(vm.focusBadge.requestedMode, 'REQUESTED');
  assert.equal(vm.focusBadge.retriedWithCompatibleFlags, true);
  assert.equal(vm.focusBadge.canAssumeIndependentFocus, false);
  assert.equal(vm.focusBadge.showCompatibleFirstTapHint, true);
  assert.equal(vm.focusBadge.severity, 'warning');
  assert.equal(vm.healthState, 'HEALTHY_ACTIVE');
  assert.equal(vm.isStaleOrDisconnected, false);
  assert.equal(formatFrameAgeMs(vm.frameAgeMs), '120ms');
  assert.equal(formatFrameAgeMs(2450), '2.5s');

  // CONFIRMED focus badge has no compatible-mode warning and permits independent-focus claim.
  const confirmed = buildFocusModeBadge({ focusMode: 'CONFIRMED' });
  assert.equal(confirmed.canAssumeIndependentFocus, true);
  assert.equal(confirmed.showCompatibleFirstTapHint, false);
  assert.equal(confirmed.severity, 'ok');

  // Gracefully handles null / older / Windows payloads without throwing.
  const empty = decodeVirtualCaptureDiagnostics(null);
  assert.equal(empty.available, false);
  assert.equal(empty.displayId, null);
  assert.equal(empty.focusBadge.mode, 'UNKNOWN');
  assert.equal(empty.healthState, 'UNKNOWN');
  assert.equal(formatFrameAgeMs(empty.frameAgeMs), null);
});

test('decodes M2 screensaver status and sanitized Android diagnostics export bundle', () => {
  const ss = decodeScreensaverStatus({
    active: true,
    canActivate: true,
    uiPreviewPaused: true,
    nativeCaptureUninterrupted: true,
    blackOverlayVisible: true,
    currentBrightness: 0.01,
    lastExitReason: 'NONE',
    refreshPreviewRequested: false,
  });
  assert.equal(ss.available, true);
  assert.equal(ss.active, true);
  assert.equal(ss.nativeCaptureUninterrupted, true);
  assert.equal(ss.currentBrightness, 0.01);

  assert.equal(decodeScreensaverStatus(undefined).available, false);
  assert.equal(
    canActivateScreensaverUi({
      isAndroid: true,
      virtualDisplayRunning: true,
      mainActivityVisible: true,
      hasActiveFault: false,
    }),
    true,
  );
  assert.equal(
    canActivateScreensaverUi({
      isAndroid: true,
      virtualDisplayRunning: false,
      mainActivityVisible: true,
      hasActiveFault: false,
    }),
    false,
  );

  const validExport = {
    protocol: 1,
    kind: 'fgaa_android_diagnostics',
    exportedAtWallMs: 1793000001000,
    app: { versionName: '0.1.0', versionCode: 10, resourceVersion: '2026.12.19' },
    runtime: {
      abi: 'arm64-v8a',
      androidSdkInt: 34,
      androidRelease: '14',
      authorizationMode: 'shizuku',
      localShizukuCaptureTier: 'MIRROR_SURFACE',
      overlayHostType: 'APPLICATION_OVERLAY',
      foregroundAppGuardState: 'MATCHED',
      focusMode: 'CONFIRMED',
      requestedFocusMode: 'REQUESTED',
      focusModeReason: '',
    },
    capture: {
      displayId: 5,
      width: 1280,
      height: 720,
      orientation: 1,
      lastFrameAtMs: 1000,
      lastFrameWallMs: 1793000000000,
      frameAgeMs: 45,
      healthState: 'HEALTHY_ACTIVE',
      recoveryAction: 'NONE',
      gameTaskState: 'ON_VIRTUAL_DISPLAY',
    },
    task: { phase: 'battle', stopReason: '' },
    screensaver: { active: false },
    tapTelemetry: { sampleCount: 12, medianPressMs: 42 },
    screenshotIncluded: false,
    screenshot: null,
    metadata: { note: 'clean' },
    redactionPolicy: 'excludes_tokens_credentials_and_config_libraries',
  };
  const decoded = decodeAndroidDiagnosticsBundle(validExport);
  assert.equal(decoded.kind, 'ready');
  if (decoded.kind !== 'ready') throw new Error('unreachable');
  assert.equal(decoded.value.sanitizationVerified, true);
  assert.equal(decoded.value.runtime.localShizukuCaptureTier, 'MIRROR_SURFACE');
  assert.equal(decoded.value.runtime.overlayHostType, 'APPLICATION_OVERLAY');
  assert.equal(decoded.value.runtime.foregroundAppGuardState, 'MATCHED');
  assert.equal(decoded.value.runtime.focusBadge.mode, 'CONFIRMED');
  assert.equal(decoded.value.capture.displayId, 5);

  // Local MediaProjection default display (displayId: 0) must be preserved as 0, while -1 maps to null.
  const localDefault = decodeAndroidDiagnosticsBundle({
    ...validExport,
    capture: { ...validExport.capture, displayId: 0 },
  });
  assert.equal(localDefault.kind, 'ready');
  if (localDefault.kind !== 'ready') throw new Error('unreachable');
  assert.equal(localDefault.value.capture.displayId, 0);

  const stoppedDisplay = decodeAndroidDiagnosticsBundle({
    ...validExport,
    capture: { ...validExport.capture, displayId: -1 },
  });
  assert.equal(stoppedDisplay.kind, 'ready');
  if (stoppedDisplay.kind !== 'ready') throw new Error('unreachable');
  assert.equal(stoppedDisplay.value.capture.displayId, null);

  // Defensively flags leaked forbidden keys even if redactionPolicy claims sanitized.
  const leaked = decodeAndroidDiagnosticsBundle({
    ...validExport,
    metadata: { access_token: 'oops' },
  });
  assert.equal(leaked.kind, 'ready');
  if (leaked.kind !== 'ready') throw new Error('unreachable');
  assert.equal(leaked.value.sanitizationVerified, false);

  // Unsupported future protocol & malformed payloads handled safely.
  assert.deepEqual(decodeAndroidDiagnosticsBundle({ ...validExport, protocol: 2 }), {
    kind: 'unsupported',
    protocol: 2,
  });
  assert.equal(decodeAndroidDiagnosticsBundle({ protocol: 1, kind: 'other' }).kind, 'invalid');
  assert.equal(decodeAndroidDiagnosticsBundle(null).kind, 'absent');
});

test('decodes M5 component versions, silent vs manual unconfigured update checks, and stop-task-before-repair guard', () => {
  const versions = decodeComponentVersions({
    apkVersion: '0.1.0',
    abi: 'arm64-v8a',
    signingFingerprint: 'AA:BB:CC',
    maaRuntimeVersion: '5.10.0',
    automationResourceVersion: '2026.12.19',
    chaldeaDataVersion: '1793000000',
  });
  assert.equal(versions.available, true);
  assert.equal(versions.apkVersion, '0.1.0');
  assert.equal(versions.automationResourceVersion, '2026.12.19');
  assert.equal(decodeComponentVersions(null).available, false);

  const startupSilent = decodeResourceUpdateCheck({ status: 'unconfigured_silent' });
  assert.equal(startupSilent.status, 'unconfigured_silent');
  assert.equal(startupSilent.showBanner, false);

  const manualUnconfigured = decodeResourceUpdateCheck({
    status: 'unconfigured',
    shouldNotifyUser: true,
    reason: 'missing_update_url',
  });
  assert.equal(manualUnconfigured.status, 'unconfigured');
  assert.equal(manualUnconfigured.showBanner, true);
  assert.equal(manualUnconfigured.reason, 'missing_update_url');

  // Matches real AndroidComponentVersionRegistry.UpdateCheckResult JSON shapes!
  const androidUpdateAvailable = decodeResourceUpdateCheck({
    status: 'update_available',
    shouldNotifyUser: true,
    selectedCandidate: { component: 'automation_resource', version: '2026.12.20' },
  });
  assert.equal(androidUpdateAvailable.status, 'update_available');
  assert.equal(androidUpdateAvailable.showBanner, true);
  assert.equal(androidUpdateAvailable.candidateVersion, '2026.12.20');

  const startupFetchFailed = decodeResourceUpdateCheck({
    status: 'fetch_failed',
    shouldNotifyUser: false,
    reason: 'network_timeout',
  });
  assert.equal(startupFetchFailed.status, 'fetch_failed');
  assert.equal(startupFetchFailed.showBanner, false);

  const manualNoCompatible = decodeResourceUpdateCheck({
    status: 'no_compatible_candidate',
    shouldNotifyUser: true,
    reason: 'abi_mismatch',
  });
  assert.equal(manualNoCompatible.status, 'no_compatible_candidate');
  assert.equal(manualNoCompatible.showBanner, true);

  // Repair & rollback are strictly blocked while a task is running.
  assert.deepEqual(
    evaluateResourceRepairUiState({
      isAndroid: true,
      taskRunning: true,
      hasPreviousGoodVersion: true,
    }),
    { canRepair: false, canRollback: false, blockReason: 'task_running_repair_blocked' },
  );
  assert.deepEqual(
    evaluateResourceRepairUiState({
      isAndroid: true,
      taskRunning: false,
      hasPreviousGoodVersion: true,
    }),
    { canRepair: true, canRollback: true, blockReason: null },
  );
  assert.deepEqual(
    evaluateResourceRepairUiState({
      isAndroid: false,
      taskRunning: false,
      hasPreviousGoodVersion: true,
    }),
    { canRepair: false, canRollback: false, blockReason: 'not_android_host' },
  );
});
