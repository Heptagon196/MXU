import { invoke } from '@tauri-apps/api/core';
import {
  decodeAndroidDiagnosticsBundle,
  decodeComponentVersions,
  decodeResourceUpdateCheck,
  decodeScreensaverStatus,
  decodeVirtualCaptureDiagnostics,
  decodeWebViewReclaimStatus,
  evaluateResourceRepairUiState,
  type AndroidComponentVersions,
  type AndroidDiagnosticsDecodeState,
  type ResourceUpdateCheckViewModel,
  type ScreensaverViewModel,
  type VirtualCaptureDiagnosticsViewModel,
  type WebViewReclaimStatusViewModel,
} from './androidRuntimeDiagnostics';

export const tapTimingExperimentModes = [
  'BASELINE',
  'FOCUS_REACQUIRE_EXTEND',
  'FPS_AWARE_SHORT_TAP',
] as const;
export type TapTimingExperimentMode = (typeof tapTimingExperimentModes)[number];

export type AndroidInvoker = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export interface AndroidBridgeRuntime {
  isAndroid?: () => boolean;
  invoke?: AndroidInvoker;
}

export interface ExportDiagnosticsOptions {
  includeScreenshot?: boolean;
  resourceVersion?: string;
  taskPhase?: string;
  stopReason?: string;
}

export interface CheckResourceUpdateOptions {
  manual?: boolean;
  updateSourceUrl?: string;
  chaldeaDataVersion?: string;
  maaRuntimeVersion?: string;
}

export interface TapTelemetryBridgeResult {
  supported: boolean;
  mode: TapTimingExperimentMode | 'UNKNOWN';
  raw: Record<string, unknown> | null;
}

export interface ResourceActionBridgeResult {
  supported: boolean;
  ok: boolean;
  blockedReason?: string;
  raw: Record<string, unknown> | null;
}

const defaultIsAndroid = (): boolean =>
  typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;

const defaultInvoke: AndroidInvoker = (command, args) =>
  args === undefined ? invoke(command) : invoke(command, args);

function resolveRuntime(runtime?: AndroidBridgeRuntime): {
  android: boolean;
  call: AndroidInvoker;
} {
  const android = runtime?.isAndroid ? runtime.isAndroid() : defaultIsAndroid();
  const call = runtime?.invoke ?? defaultInvoke;
  return { android, call };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function parseExperimentMode(raw: unknown): TapTimingExperimentMode | 'UNKNOWN' {
  if (
    typeof raw === 'string' &&
    (tapTimingExperimentModes as readonly string[]).includes(raw)
  ) {
    return raw as TapTimingExperimentMode;
  }
  return 'UNKNOWN';
}

/** Fetches and decodes combined M1 virtual capture + virtual display diagnostics (safe on desktop). */
export async function fetchVirtualCaptureDiagnostics(
  runtime?: AndroidBridgeRuntime,
): Promise<VirtualCaptureDiagnosticsViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeVirtualCaptureDiagnostics(null);
  const [captureRes, displayRes] = await Promise.allSettled([
    call('fgaa_android_virtual_capture_status'),
    call('fgaa_android_virtual_status'),
  ]);
  const captureRaw = captureRes.status === 'fulfilled' ? captureRes.value : null;
  const displayRaw = displayRes.status === 'fulfilled' ? displayRes.value : null;
  const displayObj =
    isRecord(displayRaw) && isRecord(displayRaw.display) ? displayRaw.display : displayRaw;
  return decodeVirtualCaptureDiagnostics(captureRaw, displayObj);
}

/** Queries M2 tap telemetry status (`fgaa_android_tap_telemetry_status`). */
export async function fetchTapTelemetryStatus(
  runtime?: AndroidBridgeRuntime,
): Promise<TapTelemetryBridgeResult> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return { supported: false, mode: 'UNKNOWN', raw: null };
  const raw = await call('fgaa_android_tap_telemetry_status');
  const rec = isRecord(raw) ? raw : null;
  return {
    supported: true,
    mode: parseExperimentMode(rec?.activeTimingMode ?? rec?.mode ?? rec?.policyMode),
    raw: rec,
  };
}

/** Sets M2 opt-in tap timing experiment mode (`fgaa_android_set_tap_timing_experiment`). */
export async function setTapTimingExperiment(
  mode: TapTimingExperimentMode,
  runtime?: AndroidBridgeRuntime,
): Promise<TapTelemetryBridgeResult> {
  if (!(tapTimingExperimentModes as readonly string[]).includes(mode)) {
    throw new Error(`Invalid tap timing experiment mode: ${String(mode)}`);
  }
  const { android, call } = resolveRuntime(runtime);
  if (!android) return { supported: false, mode: 'UNKNOWN', raw: null };
  const raw = await call('fgaa_android_set_tap_timing_experiment', { mode });
  const rec = isRecord(raw) ? raw : null;
  return {
    supported: true,
    mode: parseExperimentMode(rec?.activeTimingMode ?? rec?.mode ?? mode),
    raw: rec,
  };
}

/** Resets M2 tap telemetry ring buffer (`fgaa_android_reset_tap_telemetry`). */
export async function resetTapTelemetry(
  runtime?: AndroidBridgeRuntime,
): Promise<{ supported: boolean; raw: Record<string, unknown> | null }> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return { supported: false, raw: null };
  const raw = await call('fgaa_android_reset_tap_telemetry');
  return { supported: true, raw: isRecord(raw) ? raw : null };
}

/** Queries M2 in-app screensaver status (`fgaa_android_screensaver_status`). */
export async function fetchScreensaverStatus(
  runtime?: AndroidBridgeRuntime,
): Promise<ScreensaverViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeScreensaverStatus(null);
  const raw = await call('fgaa_android_screensaver_status');
  return decodeScreensaverStatus(raw);
}

/** Activates M2 in-app screensaver (`fgaa_android_screensaver_start`). */
export async function startScreensaver(
  runtime?: AndroidBridgeRuntime,
): Promise<ScreensaverViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeScreensaverStatus(null);
  const raw = await call('fgaa_android_screensaver_start');
  return decodeScreensaverStatus(raw);
}

/** Stops M2 in-app screensaver (`fgaa_android_screensaver_stop`). */
export async function stopScreensaver(
  runtime?: AndroidBridgeRuntime,
): Promise<ScreensaverViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeScreensaverStatus(null);
  const raw = await call('fgaa_android_screensaver_stop');
  return decodeScreensaverStatus(raw);
}

/** Queries Android long-farming WebView reclaim status & persisted preference (`fgaa_android_webview_reclaim_status`). */
export async function fetchWebViewReclaimStatus(
  runtime?: AndroidBridgeRuntime,
): Promise<WebViewReclaimStatusViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeWebViewReclaimStatus(null);
  const raw = await call('fgaa_android_webview_reclaim_status');
  return decodeWebViewReclaimStatus(raw);
}

/** Persists the Android long-farming WebView reclaim switch (`fgaa_android_set_webview_reclaim_enabled`). */
export async function setWebViewReclaimEnabled(
  enabled: boolean,
  runtime?: AndroidBridgeRuntime,
): Promise<WebViewReclaimStatusViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeWebViewReclaimStatus(null);
  const raw = await call('fgaa_android_set_webview_reclaim_enabled', {
    enabled: Boolean(enabled),
  });
  return decodeWebViewReclaimStatus(raw);
}

/** Reports frontend dirty-editor / AI-streaming reclaim guard state (`fgaa_android_set_webview_reclaim_blocked`). */
export async function setWebViewReclaimBlocked(
  blocked: boolean,
  reason?: string,
  runtime?: AndroidBridgeRuntime,
): Promise<WebViewReclaimStatusViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeWebViewReclaimStatus(null);
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  const args: Record<string, unknown> = { blocked: Boolean(blocked) };
  if (trimmedReason) {
    args.reason = trimmedReason;
  }
  const raw = await call('fgaa_android_set_webview_reclaim_blocked', args);
  return decodeWebViewReclaimStatus(raw);
}

/**
 * Exports M2 sanitized Android diagnostics bundle (`fgaa_android_export_diagnostics`).
 * Tauri v2 maps camelCase JS keys (`includeScreenshot`, `resourceVersion`, `taskPhase`, `stopReason`)
 * to Rust snake_case parameters automatically.
 */
export async function exportAndroidDiagnostics(
  options: ExportDiagnosticsOptions = {},
  runtime?: AndroidBridgeRuntime,
): Promise<AndroidDiagnosticsDecodeState> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return { kind: 'absent' };
  const args: Record<string, unknown> = {
    includeScreenshot: options.includeScreenshot === true,
  };
  if (options.resourceVersion !== undefined) args.resourceVersion = options.resourceVersion;
  if (options.taskPhase !== undefined) args.taskPhase = options.taskPhase;
  if (options.stopReason !== undefined) args.stopReason = options.stopReason;
  const raw = await call('fgaa_android_export_diagnostics', args);
  return decodeAndroidDiagnosticsBundle(raw);
}

/** Queries M5 independent component versions (`fgaa_android_component_versions`). */
export async function fetchAndroidComponentVersions(
  runtime?: AndroidBridgeRuntime,
): Promise<AndroidComponentVersions> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeComponentVersions(null);
  const raw = await call('fgaa_android_component_versions');
  return decodeComponentVersions(raw);
}

/**
 * Triggers M5 atomic automation resource repair (`fgaa_android_repair_automation_resources`).
 * Passes Tauri v2 camelCase `{ bundlePath }` and blocks early when `taskRunning === true`.
 */
export async function repairAutomationResources(
  bundlePath: string,
  options: { taskRunning?: boolean } = {},
  runtime?: AndroidBridgeRuntime,
): Promise<ResourceActionBridgeResult> {
  const trimmed = bundlePath.trim();
  if (!trimmed) throw new Error('bundlePath is required');
  const { android, call } = resolveRuntime(runtime);
  const guard = evaluateResourceRepairUiState({
    isAndroid: android,
    taskRunning: options.taskRunning === true,
    hasPreviousGoodVersion: false,
  });
  if (!guard.canRepair) {
    return {
      supported: android,
      ok: false,
      blockedReason: guard.blockReason ?? 'repair_blocked',
      raw: null,
    };
  }
  const raw = await call('fgaa_android_repair_automation_resources', { bundlePath: trimmed });
  const rec = isRecord(raw) ? raw : null;
  const ok = rec ? rec.ok !== false && rec.status !== 'failed' && rec.status !== 'blocked' : true;
  const reason =
    typeof rec?.code === 'string' && rec.code
      ? rec.code
      : typeof rec?.reason === 'string' && rec.reason
        ? rec.reason
        : undefined;
  return {
    supported: true,
    ok,
    ...(!ok && reason ? { blockedReason: reason } : {}),
    raw: rec,
  };
}

/**
 * Rolls back M5 automation resources to `previousGoodVersion` (`fgaa_android_rollback_automation_resources`).
 * Blocks early when `taskRunning === true`.
 */
export async function rollbackAutomationResources(
  options: { taskRunning?: boolean; hasPreviousGoodVersion?: boolean } = {},
  runtime?: AndroidBridgeRuntime,
): Promise<ResourceActionBridgeResult> {
  const { android, call } = resolveRuntime(runtime);
  const guard = evaluateResourceRepairUiState({
    isAndroid: android,
    taskRunning: options.taskRunning === true,
    hasPreviousGoodVersion: options.hasPreviousGoodVersion ?? true,
  });
  if (!guard.canRollback) {
    return {
      supported: android,
      ok: false,
      blockedReason: guard.blockReason ?? 'no_previous_good_version',
      raw: null,
    };
  }
  const raw = await call('fgaa_android_rollback_automation_resources');
  const rec = isRecord(raw) ? raw : null;
  const ok = rec ? rec.ok !== false && rec.status !== 'failed' && rec.status !== 'blocked' : true;
  const reason =
    typeof rec?.code === 'string' && rec.code
      ? rec.code
      : typeof rec?.reason === 'string' && rec.reason
        ? rec.reason
        : undefined;
  return {
    supported: true,
    ok,
    ...(!ok && reason ? { blockedReason: reason } : {}),
    raw: rec,
  };
}

/**
 * Checks M5 automation resource updates (`fgaa_android_check_automation_resource_update`).
 * Passes Tauri v2 camelCase keys (`manual`, `updateSourceUrl`, `chaldeaDataVersion`, `maaRuntimeVersion`).
 */
export async function checkAutomationResourceUpdate(
  options: CheckResourceUpdateOptions = {},
  runtime?: AndroidBridgeRuntime,
): Promise<ResourceUpdateCheckViewModel> {
  const { android, call } = resolveRuntime(runtime);
  if (!android) return decodeResourceUpdateCheck(null);
  const args: Record<string, unknown> = {
    manual: options.manual === true,
  };
  if (options.updateSourceUrl !== undefined) args.updateSourceUrl = options.updateSourceUrl;
  if (options.chaldeaDataVersion !== undefined) args.chaldeaDataVersion = options.chaldeaDataVersion;
  if (options.maaRuntimeVersion !== undefined) args.maaRuntimeVersion = options.maaRuntimeVersion;
  const raw = await call('fgaa_android_check_automation_resource_update', args);
  return decodeResourceUpdateCheck(raw);
}
