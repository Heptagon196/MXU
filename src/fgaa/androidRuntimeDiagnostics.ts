export const virtualFocusModes = [
  'REQUESTED',
  'CONFIRMED',
  'COMPATIBLE',
  'UNCONFIRMED',
] as const;
export type VirtualFocusMode = (typeof virtualFocusModes)[number];
export type DecodedFocusMode = VirtualFocusMode | 'UNKNOWN';

export const captureHealthStates = [
  'HEALTHY_ACTIVE',
  'STATIC_SCREEN_VALID',
  'WAITING_FIRST_FRAME',
  'STALE_NO_FRAMES',
  'PERMISSION_DISCONNECTED',
  'GAME_EXITED',
  'DISCONNECTED',
] as const;
export type CaptureHealthState = (typeof captureHealthStates)[number];
export type DecodedCaptureHealthState = CaptureHealthState | 'UNKNOWN';

export interface FocusModeBadgeViewModel {
  mode: DecodedFocusMode;
  requestedMode: DecodedFocusMode | null;
  reason: string;
  retriedWithCompatibleFlags: boolean;
  severity: 'ok' | 'info' | 'warning';
  canAssumeIndependentFocus: boolean;
  /** True for COMPATIBLE / UNCONFIRMED so UI shows expandable first-tap focus explanation. */
  showCompatibleFirstTapHint: boolean;
}

export interface VirtualCaptureDiagnosticsViewModel {
  available: boolean;
  active: boolean;
  requesting: boolean;
  draining: boolean;
  displayId: number | null;
  width: number;
  height: number;
  orientation: number;
  awaitingFreshFrame: boolean;
  focusBadge: FocusModeBadgeViewModel;
  healthState: DecodedCaptureHealthState;
  recoveryAction: string;
  gameTaskState: string;
  lastFrameAtMs: number | null;
  lastFrameWallMs: number | null;
  frameAgeMs: number | null;
  isStaleOrDisconnected: boolean;
  error: string;
}

export interface ScreensaverViewModel {
  available: boolean;
  active: boolean;
  canActivate: boolean;
  uiPreviewPaused: boolean;
  nativeCaptureUninterrupted: boolean;
  blackOverlayVisible: boolean;
  currentBrightness: number | null;
  lastExitReason: string;
  refreshPreviewRequested: boolean;
}

export type WebViewReclaimMode = 'none' | 'background_finish' | 'screensaver_blank';

export interface WebViewReclaimStatusViewModel {
  available: boolean;
  enabled: boolean;
  blocked: boolean;
  reason: string;
  reclaimed: boolean;
  mode: WebViewReclaimMode;
  reclaimCount: number;
  restoredFromReclaim: boolean;
  delayMs: number;
}

export interface AndroidDiagnosticsSummary {
  protocol: 1;
  kind: 'fgaa_android_diagnostics';
  exportedAtWallMs: number;
  app: {
    versionName: string;
    versionCode: number;
    resourceVersion: string;
  };
  runtime: {
    abi: string;
    androidSdkInt: number;
    androidRelease: string;
    authorizationMode: string;
    localShizukuCaptureTier: string;
    overlayHostType: string;
    foregroundAppGuardState: string;
    focusBadge: FocusModeBadgeViewModel;
  };
  capture: {
    displayId: number | null;
    width: number;
    height: number;
    orientation: number;
    lastFrameAtMs: number | null;
    lastFrameWallMs: number | null;
    frameAgeMs: number | null;
    healthState: DecodedCaptureHealthState;
    recoveryAction: string;
    gameTaskState: string;
  };
  task: {
    phase: string;
    stopReason: string;
  };
  screensaverActive: boolean;
  tapTelemetry: Record<string, unknown> | null;
  screenshotIncluded: boolean;
  screenshot: {
    width: number;
    height: number;
    mimeType: string;
    byteLength: number;
    sha256: string;
  } | null;
  metadata: Record<string, string>;
  redactionPolicy: string;
  sanitizationVerified: boolean;
}

export type AndroidDiagnosticsDecodeState =
  | { kind: 'absent' }
  | { kind: 'ready'; value: AndroidDiagnosticsSummary }
  | { kind: 'unsupported'; protocol: number }
  | { kind: 'invalid'; field: string };

export interface AndroidComponentVersions {
  available: boolean;
  apkVersion: string | null;
  abi: string | null;
  signingFingerprint: string | null;
  maaRuntimeVersion: string | null;
  automationResourceVersion: string | null;
  chaldeaDataVersion: string | null;
}

export type ResourceUpdateCheckStatus =
  | 'update_available'
  | 'up_to_date'
  | 'unconfigured_silent'
  | 'unconfigured'
  | 'no_compatible_candidate'
  | 'fetch_failed'
  | 'incompatible'
  | 'error'
  | 'unknown';

export interface ResourceUpdateCheckViewModel {
  status: ResourceUpdateCheckStatus;
  showBanner: boolean;
  candidateVersion: string | null;
  reason: string;
}

export interface ResourceRepairUiState {
  canRepair: boolean;
  canRollback: boolean;
  blockReason: 'not_android_host' | 'task_running_repair_blocked' | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const asString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

const asNullableString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value : null;

const asBool = (value: unknown, fallback = false): boolean =>
  typeof value === 'boolean' ? value : fallback;

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const asNonNegNumberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

const asNonNegIntOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

const asPositiveIntOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

function parseFocusMode(value: unknown): DecodedFocusMode {
  if (typeof value === 'string' && (virtualFocusModes as readonly string[]).includes(value)) {
    return value as VirtualFocusMode;
  }
  return 'UNKNOWN';
}

function parseHealthState(value: unknown): DecodedCaptureHealthState {
  if (typeof value === 'string' && (captureHealthStates as readonly string[]).includes(value)) {
    return value as CaptureHealthState;
  }
  return 'UNKNOWN';
}

export function buildFocusModeBadge(options: {
  focusMode: unknown;
  requestedFocusMode?: unknown;
  focusModeReason?: unknown;
  focusModeRetried?: unknown;
}): FocusModeBadgeViewModel {
  const mode = parseFocusMode(options.focusMode);
  const requestedRaw = options.requestedFocusMode;
  const requestedMode =
    requestedRaw !== undefined && requestedRaw !== null && requestedRaw !== ''
      ? parseFocusMode(requestedRaw)
      : null;
  const severity: FocusModeBadgeViewModel['severity'] =
    mode === 'CONFIRMED' ? 'ok' : mode === 'REQUESTED' ? 'info' : 'warning';
  return {
    mode,
    requestedMode,
    reason: asString(options.focusModeReason),
    retriedWithCompatibleFlags: asBool(options.focusModeRetried, false),
    severity,
    canAssumeIndependentFocus: mode === 'CONFIRMED',
    showCompatibleFirstTapHint: mode === 'COMPATIBLE' || mode === 'UNCONFIRMED',
  };
}

/**
 * Decodes Android VirtualNativeCapture.status() (`display_id`) and/or VirtualDisplayService
 * (`displayId`, `requestedFocusMode`, `focusMode`, `focusModeReason`, `focusModeRetried`) JSON
 * into a unified UI view-model. Gracefully handles older or non-Android/Windows payloads.
 */
export function decodeVirtualCaptureDiagnostics(
  captureRaw: unknown,
  displayRaw?: unknown,
): VirtualCaptureDiagnosticsViewModel {
  const cap = isRecord(captureRaw) ? captureRaw : null;
  const disp = isRecord(displayRaw) ? displayRaw : null;
  const available = cap !== null || disp !== null;

  const displayId =
    asPositiveIntOrNull(cap?.display_id) ??
    asPositiveIntOrNull(cap?.displayId) ??
    asPositiveIntOrNull(disp?.displayId) ??
    asPositiveIntOrNull(disp?.display_id);

  const focusModeSource =
    (typeof cap?.focusMode === 'string' && cap.focusMode.length > 0 ? cap.focusMode : undefined) ??
    disp?.focusMode;

  const focusBadge = buildFocusModeBadge({
    focusMode: focusModeSource,
    requestedFocusMode: disp?.requestedFocusMode ?? cap?.requestedFocusMode,
    focusModeReason: disp?.focusModeReason ?? cap?.focusModeReason,
    focusModeRetried: disp?.focusModeRetried ?? cap?.focusModeRetried,
  });

  const healthState = parseHealthState(cap?.healthState ?? disp?.healthState);
  const frameAgeMs = asNonNegNumberOrNull(cap?.frameAgeMs ?? disp?.frameAgeMs);
  const lastFrameAtMs = asPositiveIntOrNull(cap?.lastFrameAtMs ?? disp?.lastFrameAtMs);
  const lastFrameWallMs = asPositiveIntOrNull(cap?.lastFrameWallMs ?? disp?.lastFrameWallMs);
  const gameTaskState =
    asString(cap?.gameTaskState).trim() || asString(disp?.gameTaskState).trim();

  const isStaleOrDisconnected =
    healthState === 'STALE_NO_FRAMES' ||
    healthState === 'PERMISSION_DISCONNECTED' ||
    healthState === 'GAME_EXITED' ||
    healthState === 'DISCONNECTED';

  return {
    available,
    active: asBool(cap?.active, false),
    requesting: asBool(cap?.requesting, false),
    draining: asBool(cap?.draining, false),
    displayId,
    width: asNumber(cap?.width ?? disp?.width, 0),
    height: asNumber(cap?.height ?? disp?.height, 0),
    orientation: asNumber(cap?.orientation ?? disp?.orientation, 0),
    awaitingFreshFrame: asBool(cap?.awaitingFreshFrame ?? disp?.awaitingFreshFrame, false),
    focusBadge,
    healthState,
    recoveryAction: asString(cap?.recoveryAction ?? disp?.recoveryAction, 'NONE'),
    gameTaskState,
    lastFrameAtMs,
    lastFrameWallMs,
    frameAgeMs,
    isStaleOrDisconnected,
    error: asString(cap?.error),
  };
}

/** Formats frame age in milliseconds for runtime status display (returns null when unavailable). */
export function formatFrameAgeMs(frameAgeMs: number | null): string | null {
  if (frameAgeMs === null || !Number.isFinite(frameAgeMs) || frameAgeMs < 0) return null;
  if (frameAgeMs < 1000) return `${Math.round(frameAgeMs)}ms`;
  return `${(frameAgeMs / 1000).toFixed(1)}s`;
}

/** Decodes ScreensaverSnapshot JSON gracefully (safe on Windows / older builds). */
export function decodeScreensaverStatus(raw: unknown): ScreensaverViewModel {
  if (!isRecord(raw)) {
    return {
      available: false,
      active: false,
      canActivate: false,
      uiPreviewPaused: false,
      nativeCaptureUninterrupted: false,
      blackOverlayVisible: false,
      currentBrightness: null,
      lastExitReason: 'NONE',
      refreshPreviewRequested: false,
    };
  }
  return {
    available: true,
    active: asBool(raw.active, false),
    canActivate: asBool(raw.canActivate, false),
    uiPreviewPaused: asBool(raw.uiPreviewPaused, false),
    nativeCaptureUninterrupted: asBool(raw.nativeCaptureUninterrupted, true),
    blackOverlayVisible: asBool(raw.blackOverlayVisible, false),
    currentBrightness:
      typeof raw.currentBrightness === 'number' && Number.isFinite(raw.currentBrightness)
        ? raw.currentBrightness
        : null,
    lastExitReason: asString(raw.lastExitReason, 'NONE'),
    refreshPreviewRequested: asBool(raw.refreshPreviewRequested, false),
  };
}

/** Decodes Android WebView long-farming memory reclaim status JSON (safe on desktop / older builds). */
export function decodeWebViewReclaimStatus(raw: unknown): WebViewReclaimStatusViewModel {
  if (!isRecord(raw)) {
    return {
      available: false,
      enabled: true,
      blocked: false,
      reason: '',
      reclaimed: false,
      mode: 'none',
      reclaimCount: 0,
      restoredFromReclaim: false,
      delayMs: 60_000,
    };
  }
  const rawMode = raw.mode;
  const mode: WebViewReclaimMode =
    rawMode === 'background_finish' || rawMode === 'screensaver_blank' ? rawMode : 'none';
  return {
    available: true,
    enabled: asBool(raw.enabled, true),
    blocked: asBool(raw.blocked, false),
    reason: asString(raw.reason),
    reclaimed: asBool(raw.reclaimed, false),
    mode,
    reclaimCount: Math.max(0, Math.floor(asNumber(raw.reclaimCount, 0))),
    restoredFromReclaim: asBool(raw.restoredFromReclaim, false),
    delayMs: Math.max(0, Math.floor(asNumber(raw.delayMs, 60_000))),
  };
}

/** Frontend guard matching Android ScreensaverEligibility preconditions. */
export function canActivateScreensaverUi(options: {
  isAndroid: boolean;
  virtualDisplayRunning: boolean;
  mainActivityVisible: boolean;
  hasActiveFault: boolean;
}): boolean {
  return (
    options.isAndroid &&
    options.virtualDisplayRunning &&
    options.mainActivityVisible &&
    !options.hasActiveFault
  );
}

const FORBIDDEN_DIAGNOSTICS_KEYS = [
  'token',
  'password',
  'secret',
  'cookie',
  'battle_library',
  'battleconfig',
  'fgaa_chaldea',
  'fgaa_party_editor',
  'friend_names',
];

/** Decodes AndroidDiagnosticsExporter v1 JSON payload (`kind: "fgaa_android_diagnostics"`). */
export function decodeAndroidDiagnosticsBundle(raw: unknown): AndroidDiagnosticsDecodeState {
  if (raw === null || raw === undefined) return { kind: 'absent' };
  if (!isRecord(raw)) return { kind: 'invalid', field: 'root' };
  if (typeof raw.protocol !== 'number' || !Number.isSafeInteger(raw.protocol) || raw.protocol <= 0) {
    return { kind: 'invalid', field: 'protocol' };
  }
  if (raw.protocol !== 1) return { kind: 'unsupported', protocol: raw.protocol };
  if (raw.kind !== 'fgaa_android_diagnostics') return { kind: 'invalid', field: 'kind' };
  if (!isRecord(raw.app)) return { kind: 'invalid', field: 'app' };
  if (!isRecord(raw.runtime)) return { kind: 'invalid', field: 'runtime' };
  if (!isRecord(raw.capture)) return { kind: 'invalid', field: 'capture' };
  if (!isRecord(raw.task)) return { kind: 'invalid', field: 'task' };

  const metadata: Record<string, string> = {};
  let hasForbiddenKey = false;
  if (isRecord(raw.metadata)) {
    for (const [k, v] of Object.entries(raw.metadata)) {
      const lower = k.toLowerCase();
      if (FORBIDDEN_DIAGNOSTICS_KEYS.some((frag) => lower.includes(frag))) {
        hasForbiddenKey = true;
      }
      if (typeof v === 'string') metadata[k] = v;
    }
  }

  const screenshotRaw = isRecord(raw.screenshot) ? raw.screenshot : null;
  const redactionPolicy = asString(raw.redactionPolicy);

  return {
    kind: 'ready',
    value: {
      protocol: 1,
      kind: 'fgaa_android_diagnostics',
      exportedAtWallMs: asNumber(raw.exportedAtWallMs, 0),
      app: {
        versionName: asString(raw.app.versionName),
        versionCode: asNumber(raw.app.versionCode, 0),
        resourceVersion: asString(raw.app.resourceVersion),
      },
      runtime: {
        abi: asString(raw.runtime.abi),
        androidSdkInt: asNumber(raw.runtime.androidSdkInt, 0),
        androidRelease: asString(raw.runtime.androidRelease),
        authorizationMode: asString(raw.runtime.authorizationMode),
        localShizukuCaptureTier: asString(raw.runtime.localShizukuCaptureTier, 'NONE'),
        overlayHostType: asString(raw.runtime.overlayHostType, 'NONE'),
        foregroundAppGuardState: asString(raw.runtime.foregroundAppGuardState, 'DISABLED'),
        focusBadge: buildFocusModeBadge({
          focusMode: raw.runtime.focusMode,
          requestedFocusMode: raw.runtime.requestedFocusMode,
          focusModeReason: raw.runtime.focusModeReason,
        }),
      },
      capture: {
        displayId: asNonNegIntOrNull(raw.capture.displayId),
        width: asNumber(raw.capture.width, 0),
        height: asNumber(raw.capture.height, 0),
        orientation: asNumber(raw.capture.orientation, 0),
        lastFrameAtMs: asPositiveIntOrNull(raw.capture.lastFrameAtMs),
        lastFrameWallMs: asPositiveIntOrNull(raw.capture.lastFrameWallMs),
        frameAgeMs: asNonNegNumberOrNull(raw.capture.frameAgeMs),
        healthState: parseHealthState(raw.capture.healthState),
        recoveryAction: asString(raw.capture.recoveryAction, 'NONE'),
        gameTaskState: asString(raw.capture.gameTaskState),
      },
      task: {
        phase: asString(raw.task.phase, 'idle'),
        stopReason: asString(raw.task.stopReason),
      },
      screensaverActive: isRecord(raw.screensaver) ? asBool(raw.screensaver.active, false) : false,
      tapTelemetry: isRecord(raw.tapTelemetry) ? { ...raw.tapTelemetry } : null,
      screenshotIncluded: asBool(raw.screenshotIncluded, false),
      screenshot: screenshotRaw
        ? {
            width: asNumber(screenshotRaw.width, 0),
            height: asNumber(screenshotRaw.height, 0),
            mimeType: asString(screenshotRaw.mimeType, 'image/png'),
            byteLength: asNumber(screenshotRaw.byteLength, 0),
            sha256: asString(screenshotRaw.sha256),
          }
        : null,
      metadata,
      redactionPolicy,
      sanitizationVerified:
        redactionPolicy === 'excludes_tokens_credentials_and_config_libraries' && !hasForbiddenKey,
    },
  };
}

/** Decodes Android M5 independent component version registry JSON (safe on Windows / older builds). */
export function decodeComponentVersions(raw: unknown): AndroidComponentVersions {
  if (!isRecord(raw)) {
    return {
      available: false,
      apkVersion: null,
      abi: null,
      signingFingerprint: null,
      maaRuntimeVersion: null,
      automationResourceVersion: null,
      chaldeaDataVersion: null,
    };
  }
  return {
    available: true,
    apkVersion: asNullableString(raw.apkVersion),
    abi: asNullableString(raw.abi),
    signingFingerprint: asNullableString(raw.signingFingerprint),
    maaRuntimeVersion: asNullableString(raw.maaRuntimeVersion),
    automationResourceVersion: asNullableString(raw.automationResourceVersion),
    chaldeaDataVersion: asNullableString(raw.chaldeaDataVersion),
  };
}

/** Decodes M5 update check result, keeping startup unconfigured state silent (`unconfigured_silent`). */
export function decodeResourceUpdateCheck(raw: unknown): ResourceUpdateCheckViewModel {
  if (!isRecord(raw)) {
    return { status: 'unknown', showBanner: false, candidateVersion: null, reason: '' };
  }
  const known: ResourceUpdateCheckStatus[] = [
    'update_available',
    'up_to_date',
    'unconfigured_silent',
    'unconfigured',
    'no_compatible_candidate',
    'fetch_failed',
    'incompatible',
    'error',
  ];
  const status: ResourceUpdateCheckStatus =
    typeof raw.status === 'string' && known.includes(raw.status as ResourceUpdateCheckStatus)
      ? (raw.status as ResourceUpdateCheckStatus)
      : 'unknown';
  const defaultShowBanner =
    status === 'update_available' ||
    status === 'unconfigured' ||
    status === 'no_compatible_candidate' ||
    status === 'fetch_failed' ||
    status === 'incompatible' ||
    status === 'error';
  const showBanner =
    typeof raw.shouldNotifyUser === 'boolean' ? raw.shouldNotifyUser : defaultShowBanner;
  const nestedVersion = isRecord(raw.selectedCandidate)
    ? raw.selectedCandidate.version
    : undefined;
  return {
    status,
    showBanner,
    candidateVersion: asNullableString(nestedVersion ?? raw.candidateVersion ?? raw.version),
    reason: asString(raw.reason ?? raw.message),
  };
}

/** Enforces M5 stop-task-before-repair UI state guard. */
export function evaluateResourceRepairUiState(options: {
  isAndroid: boolean;
  taskRunning: boolean;
  hasPreviousGoodVersion: boolean;
}): ResourceRepairUiState {
  if (!options.isAndroid) {
    return { canRepair: false, canRollback: false, blockReason: 'not_android_host' };
  }
  if (options.taskRunning) {
    return { canRepair: false, canRollback: false, blockReason: 'task_running_repair_blocked' };
  }
  return {
    canRepair: true,
    canRollback: options.hasPreviousGoodVersion,
    blockReason: null,
  };
}
