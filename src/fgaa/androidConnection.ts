import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import i18next from 'i18next';
import type { ConnectionStatus, ControllerConfig } from '@/types/maa';

export interface AndroidConnectionStoreState {
  ownerId: string | null;
  source: AndroidScreenMode;
  localBackend: LocalAndroidBackend;
  activeBackend: ActiveAndroidBackend;
  connected: boolean;
  busy: boolean;
  activeStep: AndroidOrchestrationStep | null;
  overlayShowing: boolean;
  permissionsReady: boolean;
  hasError: boolean;
  triggerConnect: (() => Promise<boolean>) | null;
  triggerDisconnect: (() => Promise<boolean>) | null;
  openConnectionModal: ((highlightError?: boolean) => void) | null;
}

export const INITIAL_ANDROID_CONNECTION_STORE_STATE: AndroidConnectionStoreState = {
  ownerId: null,
  source: 'local',
  localBackend: 'shizuku',
  activeBackend: 'NONE',
  connected: false,
  busy: false,
  activeStep: null,
  overlayShowing: false,
  permissionsReady: false,
  hasError: false,
  triggerConnect: null,
  triggerDisconnect: null,
  openConnectionModal: null,
};

export const useAndroidConnectionStore = create<AndroidConnectionStoreState>(() => ({
  ...INITIAL_ANDROID_CONNECTION_STORE_STATE,
}));

export const VIRTUAL_DISPLAY_RESOLUTION_STORAGE_KEY = 'fgaa-android-display-mode';
export const DEFAULT_VIRTUAL_DISPLAY_RESOLUTION = '1280x720';
export const VIRTUAL_DISPLAY_RESOLUTION_PRESETS = ['1280x720', '1920x1080', 'auto'] as const;
export type VirtualDisplayResolutionPreset = (typeof VIRTUAL_DISPLAY_RESOLUTION_PRESETS)[number];

const CUSTOM_VIRTUAL_RESOLUTION_RE = /^(\d{3,4})x(\d{3,4})$/;

export function isPresetVirtualDisplayResolution(
  value: string,
): value is VirtualDisplayResolutionPreset {
  return (VIRTUAL_DISPLAY_RESOLUTION_PRESETS as readonly string[]).includes(value);
}

/**
 * Resolves the virtual display resolution preference:
 * - Unset/empty/invalid configs default to `1280x720` (low-overhead 720p tier, no `1600x720` bloat).
 * - Explicit saved presets (`1280x720`, `1920x1080`, `auto`) and valid custom `WxH` overrides
 *   are preserved intact.
 */
export function resolveVirtualDisplayResolution(saved: string | null | undefined): string {
  const trimmed = typeof saved === 'string' ? saved.trim() : '';
  if (!trimmed) return DEFAULT_VIRTUAL_DISPLAY_RESOLUTION;
  if (isPresetVirtualDisplayResolution(trimmed)) return trimmed;
  const match = CUSTOM_VIRTUAL_RESOLUTION_RE.exec(trimmed);
  if (match) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width >= 320 && height >= 320 && width <= 8192 && height <= 8192) {
      return `${width}x${height}`;
    }
  }
  return DEFAULT_VIRTUAL_DISPLAY_RESOLUTION;
}

export function parseVirtualDisplayResolution(resolution: string): {
  width: number;
  height: number;
} {
  const resolved = resolveVirtualDisplayResolution(resolution);
  if (resolved === 'auto') {
    return { width: 0, height: 0 };
  }
  const [width, height] = resolved.split('x').map((part) => Number(part));
  return { width, height };
}

export const isAndroidNativeHost = () =>
  typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;

export type NativeCapture = {
  active: boolean;
  requesting: boolean;
  session: number;
  width: number;
  height: number;
};

export type NativeInput = {
  enabled: boolean;
  pending?: boolean;
  heldContacts?: number;
  fault?: string;
};

export type VirtualCapture = NativeCapture & {
  display_id: number;
  draining: boolean;
  error: string;
  orientation?: number;
  focusMode?: string;
  requestedFocusMode?: string;
  focusModeReason?: string;
  focusModeRetried?: boolean;
};

export type LocalShizukuCaptureTier =
  | 'MIRROR_SURFACE'
  | 'SYSTEM_SCREEN_CAPTURE'
  | 'SCREENCAP_RAW'
  | 'NONE';

export type OverlayHostType =
  | 'APPLICATION_OVERLAY'
  | 'ACCESSIBILITY_OVERLAY'
  | 'NONE';

export type ForegroundAppGuardState =
  | 'DISABLED'
  | 'MATCHED'
  | 'PAUSED_FOREIGN_APP'
  | 'PAUSED_LOCKED';

export type LocalShizukuStatus = {
  active: boolean;
  starting: boolean;
  draining: boolean;
  awaitingFreshFrame?: boolean;
  session: number;
  display_id: number;
  width: number;
  height: number;
  rotation: number;
  captureTier: LocalShizukuCaptureTier;
  overlayHostType: OverlayHostType;
  overlayGranted: boolean;
  overlayShowing: boolean;
  foregroundAppGuardState: ForegroundAppGuardState;
  foregroundAppGuardEnabled: boolean;
  screenInteractive: boolean;
  error: string;
};

export type LocalShizukuStartArgs = {
  preferredTier?: number;
  foregroundAppGuardEnabled?: boolean;
  targetPackage?: string;
};

export type OverlayPermissionStatus = {
  granted: boolean;
  hostType: string;
  showing: boolean;
};

export type OverlaySettingsResult = {
  opened: boolean;
  granted: boolean;
};

export type OverlayShizukuGrantResult = {
  granted: boolean;
  fallbackRequired: boolean;
  error: string;
};

export type ShizukuAccess = {
  available: boolean;
  supported: boolean;
  granted: boolean;
  requesting: boolean;
  canRequest: boolean;
  uid?: number;
  outcome?: string;
};

export type VirtualServiceStatus = {
  connection: string;
  error?: string;
  display?: {
    generation: number;
    displayId: number;
    frames: number;
    focusMode?: string;
    requestedFocusMode?: string;
    focusModeReason?: string;
    focusModeRetried?: boolean;
  };
};

export type AndroidScreenMode = 'local' | 'virtual';
export type LocalAndroidBackend = 'shizuku' | 'accessibility';
export type ActiveAndroidBackend =
  | 'VIRTUAL_SHIZUKU'
  | 'LOCAL_SHIZUKU'
  | 'LOCAL_ACCESSIBILITY'
  | 'NONE';

export type AndroidOrchestrationStep =
  | 'connectingShizuku'
  | 'creatingDisplay'
  | 'launchingGame'
  | 'requestingCapture'
  | 'waitingFrame'
  | 'startingStream'
  | 'connectingMaa'
  | 'disconnecting';

export type AndroidRepairAction =
  | 'requestShizuku'
  | 'openOverlaySettings'
  | 'openAccessibilitySettings'
  | null;

export type AndroidConnectionInvoker = <T = unknown>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

const defaultInvoker: AndroidConnectionInvoker = <T = unknown>(
  command: string,
  args?: Record<string, unknown>,
) => (args === undefined ? invoke<T>(command) : invoke<T>(command, args));

export function isVirtualCaptureReady(virtual: VirtualCapture | null | undefined): boolean {
  return Boolean(
    virtual &&
      virtual.active &&
      !virtual.draining &&
      virtual.session >= 0 &&
      virtual.display_id > 0 &&
      virtual.width > 0 &&
      virtual.height > 0,
  );
}

export function isLocalShizukuReady(status: LocalShizukuStatus | null | undefined): boolean {
  return Boolean(
    status &&
      status.active &&
      !status.starting &&
      !status.draining &&
      !status.awaitingFreshFrame &&
      status.session >= 0 &&
      status.display_id === 0 &&
      status.width > 0 &&
      status.height > 0,
  );
}

export function isLocalAccessibilityReady(
  capture: NativeCapture | null | undefined,
  input: NativeInput | null | undefined,
): boolean {
  return Boolean(
    input?.enabled &&
      !input.pending &&
      !input.heldContacts &&
      !input.fault &&
      capture?.active &&
      !capture.requesting &&
      capture.session >= 0 &&
      capture.width > 0 &&
      capture.height > 0,
  );
}

export function resolveActiveAndroidBackend(state: {
  virtual?: VirtualCapture | null;
  localShizuku?: LocalShizukuStatus | null;
  capture?: NativeCapture | null;
}): ActiveAndroidBackend {
  if (state.virtual?.active || state.virtual?.draining) return 'VIRTUAL_SHIZUKU';
  if (state.localShizuku?.active || state.localShizuku?.starting || state.localShizuku?.draining) {
    return 'LOCAL_SHIZUKU';
  }
  if (state.capture?.active || state.capture?.requesting) return 'LOCAL_ACCESSIBILITY';
  return 'NONE';
}

export interface AndroidConnectionSessionMemory {
  backend: ActiveAndroidBackend;
  session: number;
  settlingSinceMs: number | null;
  attemptedRebindKey: string | null;
}

export const INITIAL_ANDROID_CONNECTION_MEMORY: AndroidConnectionSessionMemory = {
  backend: 'NONE',
  session: -1,
  settlingSinceMs: null,
  attemptedRebindKey: null,
};

export type AndroidConnectionPollDecision =
  | {
      kind: 'connected';
      nextMemory: AndroidConnectionSessionMemory;
    }
  | {
      kind: 'settling';
      retryDelayMs: number;
      nextMemory: AndroidConnectionSessionMemory;
    }
  | {
      kind: 'rebind';
      rebindKey: string;
      nextMemory: AndroidConnectionSessionMemory;
    }
  | {
      kind: 'disconnected';
      nextMemory: AndroidConnectionSessionMemory;
    };

export const ROTATION_SETTLE_GRACE_MS = 2500;
export const ROTATION_SETTLE_RETRY_MS = 250;

/**
 * Pure state reconciliation for `AndroidNativeConnection` status polling across Android
 * Portrait <-> Landscape switches (FGAA <-> FGO):
 * - Preserves cold-start disconnected behavior (`memory.backend === 'NONE'` never auto-rebinds).
 * - While a previously-connected capture backend is transiently settling after an orientation
 *   change (`awaitingFreshFrame` or `0x0` pre-frame resize), holds `connected` steady for up to
 *   `settleGraceMs` and schedules a fast retry instead of flickering to "Ready" / wiping `ownerId`.
 * - If the same previously-connected backend rotated to a fresh ready session while idle and the
 *   Rust status check still saw `Disconnected`, requests a single-flight silent rebind per
 *   `(backend, session)` pair without retry loops.
 */
export function reconcileAndroidConnectionPoll(params: {
  connectionStatus: ConnectionStatus | string;
  virtual: VirtualCapture | null;
  localShizuku: LocalShizukuStatus | null;
  capture: NativeCapture | null;
  input: NativeInput | null;
  running: boolean;
  memory: AndroidConnectionSessionMemory;
  nowMs: number;
  settleGraceMs?: number;
}): AndroidConnectionPollDecision {
  const {
    connectionStatus,
    virtual,
    localShizuku,
    capture,
    input,
    running,
    memory,
    nowMs,
    settleGraceMs = ROTATION_SETTLE_GRACE_MS,
  } = params;

  const activeBackend = resolveActiveAndroidBackend({ virtual, localShizuku, capture });

  const activeSession =
    activeBackend === 'VIRTUAL_SHIZUKU'
      ? (virtual?.session ?? -1)
      : activeBackend === 'LOCAL_SHIZUKU'
        ? (localShizuku?.session ?? -1)
        : activeBackend === 'LOCAL_ACCESSIBILITY'
          ? (capture?.session ?? -1)
          : -1;

  const backendAlive =
    activeBackend === 'VIRTUAL_SHIZUKU'
      ? Boolean(virtual?.active && !virtual.draining)
      : activeBackend === 'LOCAL_SHIZUKU'
        ? Boolean(localShizuku?.active && !localShizuku.draining)
        : activeBackend === 'LOCAL_ACCESSIBILITY'
          ? Boolean(capture?.active && input?.enabled && !input.fault)
          : false;

  if (connectionStatus === 'Connected' && backendAlive) {
    return {
      kind: 'connected',
      nextMemory: {
        backend: activeBackend,
        session: activeSession,
        settlingSinceMs: null,
        attemptedRebindKey: null,
      },
    };
  }

  if (!backendAlive || memory.backend === 'NONE' || memory.backend !== activeBackend) {
    return {
      kind: 'disconnected',
      nextMemory: INITIAL_ANDROID_CONNECTION_MEMORY,
    };
  }

  const isSettlingFrame =
    activeBackend === 'LOCAL_SHIZUKU'
      ? Boolean(
          localShizuku?.active &&
            !localShizuku.draining &&
            (localShizuku.awaitingFreshFrame ||
              localShizuku.starting ||
              localShizuku.width <= 0 ||
              localShizuku.height <= 0),
        )
      : activeBackend === 'LOCAL_ACCESSIBILITY'
        ? Boolean(
            capture?.active &&
              !capture.requesting &&
              input?.enabled &&
              !input.fault &&
              (capture.width <= 0 || capture.height <= 0),
          )
        : activeBackend === 'VIRTUAL_SHIZUKU'
          ? Boolean(virtual?.active && !virtual.draining && (virtual.width <= 0 || virtual.height <= 0))
          : false;

  if (isSettlingFrame) {
    const since = memory.settlingSinceMs ?? nowMs;
    if (nowMs - since < settleGraceMs) {
      return {
        kind: 'settling',
        retryDelayMs: ROTATION_SETTLE_RETRY_MS,
        nextMemory: {
          ...memory,
          settlingSinceMs: since,
        },
      };
    }
    return {
      kind: 'disconnected',
      nextMemory: INITIAL_ANDROID_CONNECTION_MEMORY,
    };
  }

  const backendReady =
    activeBackend === 'VIRTUAL_SHIZUKU'
      ? isVirtualCaptureReady(virtual)
      : activeBackend === 'LOCAL_SHIZUKU'
        ? isLocalShizukuReady(localShizuku)
        : activeBackend === 'LOCAL_ACCESSIBILITY'
          ? isLocalAccessibilityReady(capture, input)
          : false;

  const sessionChangedOrSettled =
    activeSession >= 0 && (activeSession !== memory.session || memory.settlingSinceMs !== null);

  if (backendReady && !running && sessionChangedOrSettled) {
    const rebindKey = `${activeBackend}:${activeSession}`;
    if (memory.attemptedRebindKey !== rebindKey) {
      return {
        kind: 'rebind',
        rebindKey,
        nextMemory: {
          backend: activeBackend,
          session: memory.session,
          settlingSinceMs: null,
          attemptedRebindKey: rebindKey,
        },
      };
    }
  }

  return {
    kind: 'disconnected',
    nextMemory: INITIAL_ANDROID_CONNECTION_MEMORY,
  };
}

export function isShizukuUsable(shizuku: ShizukuAccess | null | undefined): boolean {
  return Boolean(shizuku?.available && shizuku?.supported);
}

export function chooseDefaultLocalBackend(
  shizuku: ShizukuAccess | null | undefined,
  savedPreference: LocalAndroidBackend | null | undefined,
): LocalAndroidBackend {
  if (savedPreference === 'accessibility') {
    return 'accessibility';
  }
  return isShizukuUsable(shizuku) ? 'shizuku' : 'accessibility';
}

export function getLocalShizukuStatus(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<LocalShizukuStatus> {
  return call<LocalShizukuStatus>('fgaa_android_local_shizuku_status');
}

export function startLocalShizuku(
  args: LocalShizukuStartArgs = {},
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<LocalShizukuStatus> {
  return call<LocalShizukuStatus>('fgaa_android_local_shizuku_start', args);
}

export function stopLocalShizuku(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<LocalShizukuStatus> {
  return call<LocalShizukuStatus>('fgaa_android_local_shizuku_stop');
}

export function getOverlayPermissionStatus(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<OverlayPermissionStatus> {
  return call<OverlayPermissionStatus>('fgaa_android_overlay_permission_status');
}

export function openOverlaySettings(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<OverlaySettingsResult> {
  return call<OverlaySettingsResult>('fgaa_android_open_overlay_settings');
}

export function grantOverlayViaShizuku(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<OverlayShizukuGrantResult> {
  return call<OverlayShizukuGrantResult>('fgaa_android_grant_overlay_via_shizuku');
}

export function getShizukuStatus(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<ShizukuAccess> {
  return call<ShizukuAccess>('fgaa_android_shizuku_status');
}

export type ShizukuOpenResult = {
  opened: boolean;
  installed: boolean;
};

export function requestShizukuPermission(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<ShizukuAccess> {
  return call<ShizukuAccess>('fgaa_android_shizuku_request');
}

export function openShizukuApp(
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<ShizukuOpenResult> {
  return call<ShizukuOpenResult>('fgaa_android_open_shizuku_app');
}

const activeResourcePrewarms = new Map<string, Promise<boolean>>();

/**
 * Best-effort, single-flight resource prewarm after Android device connect (Issue #23).
 *
 * - Never blocks or fails controller connection if already loaded or if resource loading
 *   is unsupported in a test mock.
 * - Deduplicates concurrent prewarm calls per `instanceId`.
 */
export function prewarmAndroidInstanceResource(params: {
  instanceId: string;
  resourcePaths: readonly string[];
  isResourceLoaded: (instanceId: string) => Promise<boolean>;
  loadResource: (instanceId: string, paths: string[]) => Promise<number[]>;
  waitForResourceResult?: (resId: number) => Promise<'succeeded' | 'failed' | string>;
  onLoaded?: () => void;
}): Promise<boolean> {
  const { instanceId, resourcePaths } = params;
  if (!instanceId || resourcePaths.length === 0) {
    return Promise.resolve(false);
  }
  const existing = activeResourcePrewarms.get(instanceId);
  if (existing) {
    return existing;
  }

  let run: Promise<boolean> | undefined;
  run = (async () => {
    try {
      const alreadyLoaded = await params.isResourceLoaded(instanceId).catch(() => false);
      if (alreadyLoaded) {
        params.onLoaded?.();
        return true;
      }
      const resIds = await params.loadResource(instanceId, [...resourcePaths]);
      if (!Array.isArray(resIds) || resIds.length === 0) {
        return false;
      }
      if (params.waitForResourceResult) {
        const results = await Promise.all(resIds.map((id) => params.waitForResourceResult!(id)));
        const ok = results.every((r) => r === 'succeeded');
        if (ok) {
          params.onLoaded?.();
        }
        return ok;
      }
      return true;
    } catch {
      return false;
    } finally {
      if (activeResourcePrewarms.get(instanceId) === run) {
        activeResourcePrewarms.delete(instanceId);
      }
    }
  })();

  activeResourcePrewarms.set(instanceId, run);
  return run;
}

/**
 * Resolves the exclusive active Android capture producer in strict priority order:
 * 1. VirtualNativeCapture (`fgaa_android_virtual_capture_status`)
 * 2. LocalShizukuCapture (`fgaa_android_local_shizuku_status`)
 * 3. LocalCaptureService + LocalInputService (`fgaa_android_capture_status` + `fgaa_android_input_status`)
 */
export async function androidControllerConfig(
  shortSide?: number,
  call: AndroidConnectionInvoker = defaultInvoker,
): Promise<ControllerConfig> {
  const virtual = await call<VirtualCapture>('fgaa_android_virtual_capture_status');
  if (isVirtualCaptureReady(virtual)) {
    return { type: 'AndroidNative', capture_session: virtual.session, display_short_side: shortSide };
  }

  let localShizuku: LocalShizukuStatus | null = null;
  try {
    localShizuku = await call<LocalShizukuStatus>('fgaa_android_local_shizuku_status');
  } catch {
    localShizuku = null;
  }
  if (isLocalShizukuReady(localShizuku)) {
    return {
      type: 'AndroidNative',
      capture_session: localShizuku!.session,
      display_short_side: shortSide,
    };
  }

  const [capture, input] = await Promise.all([
    call<NativeCapture>('fgaa_android_capture_status'),
    call<NativeInput>('fgaa_android_input_status'),
  ]);
  const reason = !input.enabled
    ? 'inputRequired'
    : input.pending || input.heldContacts || input.fault
      ? 'inputBusy'
      : !capture.active ||
          capture.requesting ||
          capture.width <= 0 ||
          capture.height <= 0 ||
          capture.session < 0
        ? 'captureRequired'
        : null;
  if (reason) {
    throw new Error(i18next.isInitialized ? i18next.t(`nativeConnection.${reason}`, { ns: 'fgaa' }) : reason);
  }
  return { type: 'AndroidNative', capture_session: capture.session, display_short_side: shortSide };
}

export interface OrchestrationOptions {
  call?: AndroidConnectionInvoker;
  delay?: (ms: number) => Promise<void>;
  onStep?: (step: AndroidOrchestrationStep) => void;
  maxPollAttempts?: number;
  pollIntervalMs?: number;
}

const defaultDelay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * One-click pipeline for Current Screen · Shizuku (`LOCAL_SHIZUKU`):
 * startLocalShizuku -> wait first valid frame -> connectMaa.
 * Cleans up via `fgaa_android_local_shizuku_stop` on mid-way failure.
 */
export async function orchestrateLocalShizukuConnect(params: {
  startArgs?: LocalShizukuStartArgs;
  connectMaa: () => Promise<void>;
  options?: OrchestrationOptions;
}): Promise<LocalShizukuStatus> {
  const call = params.options?.call ?? defaultInvoker;
  const wait = params.options?.delay ?? defaultDelay;
  const onStep = params.options?.onStep;
  const maxAttempts = params.options?.maxPollAttempts ?? 40;
  const intervalMs = params.options?.pollIntervalMs ?? 250;

  let startedByUs = false;
  try {
    let status: LocalShizukuStatus | null = null;
    try {
      status = await getLocalShizukuStatus(call);
    } catch {
      status = null;
    }

    if (!isLocalShizukuReady(status)) {
      onStep?.('connectingShizuku');
      status = await startLocalShizuku(params.startArgs ?? { preferredTier: 0 }, call);
      startedByUs = true;

      if (status.error && !status.active && !status.starting) {
        throw new Error(status.error);
      }

      if (!isLocalShizukuReady(status)) {
        onStep?.('waitingFrame');
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          await wait(intervalMs);
          status = await getLocalShizukuStatus(call);
          if (isLocalShizukuReady(status)) break;
          if (status.error && !status.active && !status.starting) {
            throw new Error(status.error);
          }
          if (!status.active && !status.starting) {
            throw new Error(status.error || 'LOCAL_SHIZUKU_STOPPED');
          }
        }
      }

      if (!isLocalShizukuReady(status)) {
        throw new Error(status?.error || 'LOCAL_SHIZUKU_FRAME_TIMEOUT');
      }
    }

    onStep?.('connectingMaa');
    await params.connectMaa();
    return status!;
  } catch (error) {
    if (startedByUs) {
      try {
        await stopLocalShizuku(call);
      } catch (cleanupError) {
        throw new Error(`${String(error)}; cleanup failed: ${String(cleanupError)}`);
      }
    }
    throw error;
  }
}

/**
 * One-click pipeline for Current Screen · Accessibility (`LOCAL_ACCESSIBILITY`):
 * - If accessibility is disabled or faulted -> open accessibility settings and return `{ openedSettings: true }`.
 * - Otherwise -> startCapture (if not already active) -> wait for consent + first frame -> auto connectMaa.
 * Cleans up via `fgaa_android_capture_stop` on mid-way failure after capture starts.
 */
export async function orchestrateLocalAccessibilityConnect(params: {
  input: NativeInput | null;
  capture: NativeCapture | null;
  connectMaa: () => Promise<void>;
  options?: OrchestrationOptions;
}): Promise<{ openedSettings: boolean }> {
  const call = params.options?.call ?? defaultInvoker;
  const wait = params.options?.delay ?? defaultDelay;
  const onStep = params.options?.onStep;
  const maxAttempts = params.options?.maxPollAttempts ?? 120;
  const intervalMs = params.options?.pollIntervalMs ?? 250;

  if (!params.input?.enabled || !!params.input.fault) {
    await call('fgaa_android_input_settings');
    return { openedSettings: true };
  }

  let startedByUs = false;
  try {
    let currentCapture = params.capture;
    if (!isLocalAccessibilityReady(currentCapture, params.input)) {
      onStep?.('requestingCapture');
      await call('fgaa_android_capture_start');
      startedByUs = true;

      let sawRequesting = false;
      let idlePolls = 0;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        currentCapture = await call<NativeCapture>('fgaa_android_capture_status');
        if (currentCapture.requesting) {
          sawRequesting = true;
          idlePolls = 0;
          onStep?.('requestingCapture');
        } else if (currentCapture.active) {
          idlePolls = 0;
          if (
            currentCapture.session >= 0 &&
            currentCapture.width > 0 &&
            currentCapture.height > 0
          ) {
            break;
          }
          onStep?.('waitingFrame');
        } else {
          idlePolls++;
          if (sawRequesting || idlePolls >= 2) {
            throw new Error('CAPTURE_CONSENT_CANCELLED');
          }
        }
        await wait(intervalMs);
      }

      if (
        !currentCapture ||
        !currentCapture.active ||
        currentCapture.requesting ||
        currentCapture.session < 0 ||
        currentCapture.width <= 0 ||
        currentCapture.height <= 0
      ) {
        throw new Error('CAPTURE_FRAME_TIMEOUT');
      }
    }

    onStep?.('connectingMaa');
    await params.connectMaa();
    return { openedSettings: false };
  } catch (error) {
    if (startedByUs) {
      try {
        await call('fgaa_android_capture_stop');
      } catch (cleanupError) {
        throw new Error(`${String(error)}; cleanup failed: ${String(cleanupError)}`);
      }
    }
    throw error;
  }
}

/**
 * One-click pipeline for Virtual Screen · Shizuku (`VIRTUAL_SHIZUKU`):
 * connect service -> create display -> launch game -> wait first frame -> start capture stream -> connectMaa.
 * Cleans up via `fgaa_android_virtual_disconnect` on mid-way failure.
 */
export async function orchestrateVirtualShizukuConnect(params: {
  packageName: string;
  resolution: string;
  compatibleOnly?: boolean;
  virtualAlreadyReady?: boolean;
  connectMaa: () => Promise<void>;
  options?: OrchestrationOptions;
}): Promise<void> {
  const call = params.options?.call ?? defaultInvoker;
  const wait = params.options?.delay ?? defaultDelay;
  const onStep = params.options?.onStep;
  const maxConnectAttempts = params.options?.maxPollAttempts ?? 60;
  const maxFrameAttempts = params.options?.maxPollAttempts ?? 40;
  const intervalMs = params.options?.pollIntervalMs ?? 250;

  if (params.virtualAlreadyReady) {
    onStep?.('connectingMaa');
    await params.connectMaa();
    return;
  }

  let createdOrStarted = false;
  try {
    onStep?.('connectingShizuku');
    let service = await call<VirtualServiceStatus>('fgaa_android_virtual_connect');
    for (
      let attempt = 0;
      service.connection === 'connecting' && attempt < maxConnectAttempts;
      attempt++
    ) {
      await wait(intervalMs);
      service = await call<VirtualServiceStatus>('fgaa_android_virtual_status');
    }
    if (service.connection !== 'connected') {
      if (service.error === 'Virtual service connection timed out (binding)') {
        throw new Error('VIRTUAL_MANAGER_WAKEUP_FAILED');
      }
      throw new Error(service.error || 'VIRTUAL_SERVICE_FAILED');
    }

    if (!service.display || service.display.displayId < 0) {
      onStep?.('creatingDisplay');
      const { width, height } = parseVirtualDisplayResolution(params.resolution);
      const createArgs: Record<string, unknown> = { width, height, density: 0 };
      if (params.compatibleOnly) {
        createArgs.compatibleOnly = true;
      }
      service = await call<VirtualServiceStatus>('fgaa_android_virtual_create', createArgs);
      createdOrStarted = true;
    }

    const generation = service.display?.generation;
    if (generation === undefined) {
      throw new Error('VIRTUAL_SERVICE_FAILED');
    }

    onStep?.('launchingGame');
    await call('fgaa_android_virtual_launch_game', {
      generation,
      packageName: params.packageName,
    });

    onStep?.('waitingFrame');
    let hasFrame = false;
    for (let attempt = 0; attempt < maxFrameAttempts; attempt++) {
      service = await call<VirtualServiceStatus>('fgaa_android_virtual_status');
      if (service.connection !== 'connected' || service.display?.generation !== generation) {
        throw new Error(service.error || 'VIRTUAL_SERVICE_FAILED');
      }
      if (service.display.frames > 0) {
        hasFrame = true;
        break;
      }
      await wait(intervalMs);
    }
    if (!hasFrame) {
      throw new Error('VIRTUAL_NO_FRAME');
    }

    onStep?.('startingStream');
    await call('fgaa_android_virtual_capture_start', { generation });
    createdOrStarted = true;

    onStep?.('connectingMaa');
    await params.connectMaa();
  } catch (error) {
    if (createdOrStarted) {
      try {
        await call('fgaa_android_virtual_disconnect');
      } catch (cleanupError) {
        throw new Error(`${String(error)}; cleanup failed: ${String(cleanupError)}`);
      }
    }
    throw error;
  }
}

export interface ClassifiedAndroidError {
  messageKey: string;
  fallbackText: string;
  repairAction: AndroidRepairAction;
}

export function classifyAndroidConnectionError(raw: unknown): ClassifiedAndroidError {
  const text = (raw instanceof Error ? raw.message : String(raw ?? ''))
    .replace(/^Error:\s*/i, '')
    .trim();
  const lower = text.toLowerCase();

  if (!text) {
    return {
      messageKey: 'nativeConnection.failed',
      fallbackText: '',
      repairAction: null,
    };
  }
  if (
    text.includes('VIRTUAL_MANAGER_WAKEUP_FAILED') ||
    text.includes('Virtual service connection timed out (binding)')
  ) {
    return {
      messageKey: 'virtualConnection.managerWakeupFailed',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (
    text.includes('OVERLAY_FALLBACK_REQUIRED') ||
    lower.includes('overlay') ||
    lower.includes('system_alert_window')
  ) {
    return {
      messageKey: 'connectionModal.errors.overlayBlocked',
      fallbackText: text,
      repairAction: 'openOverlaySettings',
    };
  }
  if (
    text.includes('LOCAL_SHIZUKU_FRAME_TIMEOUT') ||
    text.includes('CAPTURE_FRAME_TIMEOUT') ||
    text.includes('VIRTUAL_NO_FRAME')
  ) {
    return {
      messageKey: 'connectionModal.errors.frameTimeout',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (text.includes('CAPTURE_CONSENT_CANCELLED') || lower.includes('consent cancelled')) {
    return {
      messageKey: 'connectionModal.errors.captureCancelled',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (text.includes('VIRTUAL_SERVICE_FAILED')) {
    return {
      messageKey: 'virtualConnection.serviceFailed',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (lower.includes('flag_secure') || lower.includes('secure display') || lower.includes('secure_surface')) {
    return {
      messageKey: 'connectionModal.errors.secureScreen',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (lower.includes('screen_locked') || lower.includes('keyguard')) {
    return {
      messageKey: 'connectionModal.errors.screenLocked',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (text.includes('SHIZUKU_NOT_INSTALLED')) {
    return {
      messageKey: 'connectionModal.shizukuNotInstalled',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (
    lower.includes('shizuku') &&
    (lower.includes('denied') || lower.includes('permission') || lower.includes('not granted'))
  ) {
    return {
      messageKey: 'connectionModal.errors.shizukuDenied',
      fallbackText: text,
      repairAction: 'requestShizuku',
    };
  }
  if (
    lower.includes('shizuku') ||
    lower.includes('binder dead') ||
    lower.includes('binder_dead') ||
    text.includes('LOCAL_SHIZUKU_STOPPED')
  ) {
    return {
      messageKey: 'connectionModal.errors.shizukuUnavailable',
      fallbackText: text,
      repairAction: null,
    };
  }
  if (lower.includes('accessibility') || text === 'inputRequired') {
    return {
      messageKey: 'connectionModal.errors.accessibilityRequired',
      fallbackText: text,
      repairAction: 'openAccessibilitySettings',
    };
  }
  if (lower.includes('game exited')) {
    return {
      messageKey: 'connectionModal.errors.gameExited',
      fallbackText: text,
      repairAction: null,
    };
  }
  return {
    messageKey: '',
    fallbackText: text,
    repairAction: null,
  };
}
