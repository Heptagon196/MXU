import { create } from 'zustand';
import i18next from 'i18next';
import {
  incrementNativeHostLateResponse,
  markStartup,
  recordNativeHostProbeStats,
} from './startupMetrics';

export type MaaComponentState = 'not_loaded' | 'loading' | 'ready' | 'missing' | 'error';

export interface HostReadinessPayload {
  generation: number;
  ipcReady: boolean;
  pathsReady: boolean;
  configReady: boolean;
  maaState: MaaComponentState;
  maaError?: string | null;
  dataDir?: string | null;
  pathsError?: string | null;
}

export interface HostReadinessState {
  generation: number;
  ipcReady: boolean;
  pathsReady: boolean;
  configReady: boolean;
  maaState: MaaComponentState;
  maaError: string | null;
  pathsError: string | null;
  dataDir: string | null;
  /** True only after grace period while still waiting for host paths; never hides real errors. */
  slowConnecting: boolean;
  hostError: string | null;
  handshaking: boolean;
  /** Number of stale-generation events discarded. */
  staleSignalsDropped: number;
  applySnapshot: (payload: HostReadinessPayload) => boolean;
  setMaaStateLocal: (maaState: MaaComponentState, maaError?: string | null) => void;
  setSlowConnecting: (slow: boolean) => void;
  setHostError: (error: string | null) => void;
  setHandshaking: (active: boolean) => void;
  resetForTests: (initial?: Partial<HostReadinessState>) => void;
}

const isTauriRuntime = () =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const isAndroidTauriRuntime = () =>
  typeof window !== 'undefined' &&
  '__FGAA_ANDROID__' in window &&
  '__TAURI_INTERNALS__' in window;

function initialHostReadiness(): Pick<
  HostReadinessState,
  | 'generation'
  | 'ipcReady'
  | 'pathsReady'
  | 'configReady'
  | 'maaState'
  | 'maaError'
  | 'pathsError'
  | 'dataDir'
  | 'slowConnecting'
  | 'hostError'
  | 'handshaking'
  | 'staleSignalsDropped'
> {
  const tauri = isTauriRuntime();
  const androidTauri = isAndroidTauriRuntime();
  return {
    generation: 0,
    ipcReady: !androidTauri,
    // Non-Tauri WebUI and desktop Tauri have immediate local shell readiness;
    // Android Tauri waits for host `pathsReady` while keeping read-only shell views open.
    pathsReady: !tauri || !androidTauri,
    configReady: !tauri,
    maaState: tauri ? 'not_loaded' : 'ready',
    maaError: null,
    pathsError: null,
    dataDir: null,
    slowConnecting: false,
    hostError: null,
    handshaking: false,
    staleSignalsDropped: 0,
  };
}

export const useHostReadinessStore = create<HostReadinessState>((set, get) => ({
  ...initialHostReadiness(),
  applySnapshot: (payload) => {
    const current = get();
    if (
      typeof payload.generation === 'number' &&
      payload.generation > 0 &&
      current.generation > 0 &&
      payload.generation < current.generation
    ) {
      set({ staleSignalsDropped: current.staleSignalsDropped + 1 });
      return false;
    }
    const nextGen = Math.max(current.generation, payload.generation || 0);
    const nextPathsReady = Boolean(payload.pathsReady);
    const nextError = payload.pathsError ?? (nextPathsReady ? null : current.hostError);
    set({
      generation: nextGen,
      ipcReady: Boolean(payload.ipcReady),
      pathsReady: nextPathsReady,
      configReady: Boolean(payload.configReady),
      maaState: payload.maaState,
      maaError: payload.maaError ?? null,
      pathsError: payload.pathsError ?? null,
      dataDir: payload.dataDir ?? current.dataDir,
      slowConnecting: nextPathsReady ? false : current.slowConnecting,
      hostError: nextError,
    });
    return true;
  },
  setMaaStateLocal: (maaState, maaError = null) =>
    set({ maaState, maaError: maaError ?? null }),
  setSlowConnecting: (slowConnecting) => set({ slowConnecting }),
  setHostError: (hostError) =>
    set({ hostError, slowConnecting: false }),
  setHandshaking: (handshaking) => set({ handshaking }),
  resetForTests: (overrides) =>
    set({
      ...initialHostReadiness(),
      ...(overrides ?? {}),
    }),
}));

/** Guard for automation execution entry points: never allow triggering when host paths or Maa are not ready. */
export function canExecuteAutomation(
  state: Pick<HostReadinessState, 'pathsReady' | 'maaState' | 'hostError'>,
): boolean {
  return state.pathsReady && state.maaState === 'ready' && !state.hostError;
}

export interface HostHandshakeDeps {
  subscribe?: (
    handler: (payload: HostReadinessPayload) => void,
  ) => Promise<() => void>;
  queryReadiness: () => Promise<HostReadinessPayload>;
  fallbackDataDirProbe?: () => Promise<string>;
  attemptMs?: number;
  maxAttempts?: number;
  slowHintGraceMs?: number;
  onPathsReady?: () => void;
}

let activeHandshakeRun = 0;
let activeUnlisten: (() => void) | null = null;
let lastHandshakeDeps: HostHandshakeDeps | null = null;

/**
 * Subscribe to host readiness events FIRST, then query readiness with a bounded single-flight fallback probe.
 * Avoids lost early events, avoids flooding in-flight IPC requests, drops stale generations, and only shows
 * a localized "connecting" notice when startup genuinely exceeds `slowHintGraceMs`.
 */
export async function startHostReadinessHandshake(
  deps: HostHandshakeDeps,
): Promise<HostReadinessPayload> {
  lastHandshakeDeps = deps;
  const runId = ++activeHandshakeRun;
  const store = useHostReadinessStore.getState();
  store.setHandshaking(true);
  store.setHostError(null);

  const attemptMs = deps.attemptMs ?? 120;
  const maxAttempts = deps.maxAttempts ?? 80;
  const slowHintGraceMs = deps.slowHintGraceMs ?? 450;
  const startedAt = performance.now();

  markStartup('native_host_probe_start', {
    detail: { attemptMs, maxAttempts, mode: 'subscribe-then-query' },
  });

  let settled = false;
  let attempts = 0;
  let timeouts = 0;
  let errors = 0;
  let lateResponses = 0;
  const eventState: { resolved: HostReadinessPayload | null } = { resolved: null };
  let wakeEventWaiter: (() => void) | null = null;

  const graceTimer = setTimeout(() => {
    if (runId === activeHandshakeRun && !settled && !useHostReadinessStore.getState().pathsReady) {
      useHostReadinessStore.getState().setSlowConnecting(true);
    }
  }, slowHintGraceMs);

  const cleanupGrace = () => clearTimeout(graceTimer);

  // 1. Subscribe BEFORE issuing the first query so early host readiness events are never missed,
  //    but bound subscription wait (400ms) so a dropped early Android WebView IPC callback never stalls boot.
  if (deps.subscribe) {
    try {
      activeUnlisten?.();
      activeUnlisten = null;
      const subPromise = deps.subscribe((payload) => {
        if (runId !== activeHandshakeRun) return;
        const accepted = useHostReadinessStore.getState().applySnapshot(payload);
        if (accepted && payload.pathsReady) {
          eventState.resolved = payload;
          wakeEventWaiter?.();
        }
      });
      void subPromise.then(
        (unlisten) => {
          if (runId === activeHandshakeRun) {
            activeUnlisten?.();
            activeUnlisten = unlisten;
          } else {
            try {
              unlisten();
            } catch {
              // ignore late cleanup failure
            }
          }
        },
        () => {
          // Event subscription may fail before Tauri IPC initializes; bounded query fallback still recovers.
        },
      );
      let subTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        subPromise.catch(() => undefined),
        new Promise<void>((resolve) => {
          subTimer = setTimeout(resolve, 400);
        }),
      ]);
      clearTimeout(subTimer);
    } catch {
      // Event subscription may fail before Tauri IPC initializes; bounded query fallback still recovers.
    }
  }

  const finishSuccess = (payload: HostReadinessPayload) => {
    settled = true;
    cleanupGrace();
    useHostReadinessStore.getState().setHandshaking(false);
    useHostReadinessStore.getState().setSlowConnecting(false);
    recordNativeHostProbeStats({
      attempts,
      timeouts,
      errors,
      lateResponses,
      succeeded: true,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    });
    markStartup('native_host_ready', {
      once: true,
      detail: {
        generation: payload.generation,
        maaState: payload.maaState,
        attempts,
      },
    });
    deps.onPathsReady?.();
    return payload;
  };

  for (let i = 0; i < maxAttempts; i++) {
    if (runId !== activeHandshakeRun) {
      cleanupGrace();
      throw new Error('Handshake superseded');
    }
    if (eventState.resolved?.pathsReady) {
      return finishSuccess(eventState.resolved);
    }

    attempts = i + 1;
    const loopStart = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    const queryOnce = async (): Promise<HostReadinessPayload> => {
      try {
        return await deps.queryReadiness();
      } catch (err) {
        if (deps.fallbackDataDirProbe) {
          const dir = await deps.fallbackDataDirProbe();
          if (dir) {
            return {
              generation: Math.max(1, useHostReadinessStore.getState().generation),
              ipcReady: true,
              pathsReady: true,
              configReady: true,
              maaState: useHostReadinessStore.getState().maaState,
              dataDir: dir,
            };
          }
        }
        throw err;
      }
    };

    try {
      const probePromise = queryOnce().then(
        (snap) => {
          if (timedOut) {
            lateResponses += 1;
            if (settled) {
              incrementNativeHostLateResponse();
            }
          }
          if (runId === activeHandshakeRun) {
            useHostReadinessStore.getState().applySnapshot(snap);
          }
          return snap;
        },
        (error) => {
          if (timedOut) {
            lateResponses += 1;
            if (settled) {
              incrementNativeHostLateResponse();
            }
          }
          throw error;
        },
      );
      void probePromise.catch(() => {});

      const result = await Promise.race([
        probePromise,
        new Promise<HostReadinessPayload | null>((resolve) => {
          wakeEventWaiter = () => resolve(eventState.resolved);
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, attemptMs);
        }),
      ]);
      wakeEventWaiter = null;

      if (result?.pathsError) {
        settled = true;
        cleanupGrace();
        useHostReadinessStore.getState().setHandshaking(false);
        useHostReadinessStore.getState().setHostError(result.pathsError);
        recordNativeHostProbeStats({
          attempts,
          timeouts,
          errors: errors + 1,
          lateResponses,
          succeeded: false,
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        });
        throw new Error(result.pathsError);
      }

      if (result?.pathsReady) {
        return finishSuccess(result);
      }

      if (timedOut) {
        timeouts += 1;
      }
    } catch (error) {
      errors += 1;
      if (
        error instanceof Error &&
        useHostReadinessStore.getState().pathsError === error.message
      ) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      wakeEventWaiter = null;
    }

    const remaining = attemptMs - (Date.now() - loopStart);
    if (remaining > 0) {
      await new Promise<void>((resolve) => {
        const waitTimer = setTimeout(resolve, remaining);
        wakeEventWaiter = () => {
          clearTimeout(waitTimer);
          resolve();
        };
      });
      wakeEventWaiter = null;
    }
  }

  settled = true;
  cleanupGrace();
  const timeoutErr = i18next.isInitialized
    ? i18next.t('shell.nativeHostTimeout', {
        ns: 'fgaa',
        defaultValue: 'Native host startup timed out. Please retry.',
      })
    : 'Native host startup timed out. Please retry.';
  useHostReadinessStore.getState().setHandshaking(false);
  useHostReadinessStore.getState().setHostError(timeoutErr);
  recordNativeHostProbeStats({
    attempts,
    timeouts,
    errors,
    lateResponses,
    succeeded: false,
    elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
  });
  throw new Error(timeoutErr);
}

export function retryHostReadinessHandshake(): Promise<HostReadinessPayload> | null {
  if (!lastHandshakeDeps) return null;
  return startHostReadinessHandshake(lastHandshakeDeps);
}
