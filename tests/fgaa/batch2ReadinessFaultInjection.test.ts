import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  canExecuteAutomation,
  retryHostReadinessHandshake,
  startHostReadinessHandshake,
  useHostReadinessStore,
  type HostReadinessPayload,
} from '../../src/fgaa/hostReadinessStore';
import { resolveStartupScheduleConfig } from '../../src/fgaa/startupConfig';
import { useShellNavigationStore } from '../../src/fgaa/shellNavigationStore';
import { resetStartupMetricsForTests } from '../../src/fgaa/startupMetrics';

describe('Batch 2 fault injection: slow IPC, lost callbacks, offline, missing Maa, and C5 scheduling', () => {
  beforeEach(() => {
    resetStartupMetricsForTests();
    useHostReadinessStore.getState().resetForTests({
      generation: 0,
      ipcReady: false,
      pathsReady: false,
      configReady: false,
      maaState: 'not_loaded',
      maaError: null,
      pathsError: null,
      dataDir: null,
      slowConnecting: false,
      hostError: null,
      handshaking: false,
      staleSignalsDropped: 0,
    });
  });

  it('slow IPC: shows slowConnecting only after grace period, blocks execution, and clears on ready', async () => {
    let resolveQuery: ((v: HostReadinessPayload) => void) | null = null;
    const handshakePromise = startHostReadinessHandshake({
      attemptMs: 120,
      maxAttempts: 5,
      slowHintGraceMs: 25,
      queryReadiness: () =>
        new Promise<HostReadinessPayload>((resolve) => {
          resolveQuery = resolve;
        }),
    });

    // Immediately after launch, slowConnecting must not flash.
    assert.equal(useHostReadinessStore.getState().slowConnecting, false);
    assert.equal(canExecuteAutomation(useHostReadinessStore.getState()), false);

    // After grace period expires during slow IPC, localized slowConnecting flips true.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(useHostReadinessStore.getState().slowConnecting, true);
    assert.equal(canExecuteAutomation(useHostReadinessStore.getState()), false);

    resolveQuery?.({
      generation: 1,
      ipcReady: true,
      pathsReady: true,
      configReady: true,
      maaState: 'not_loaded',
      dataDir: '/data/fgaa',
    });

    const snap = await handshakePromise;
    assert.equal(snap.pathsReady, true);
    assert.equal(useHostReadinessStore.getState().slowConnecting, false);
    // Maa is still lazy/not_loaded, so execution entry points remain guarded until Maa loads.
    assert.equal(canExecuteAutomation(useHostReadinessStore.getState()), false);
  });

  it('early event before slow query resolves via subscribe-first without waiting for timeout', async () => {
    let emitEvent: ((payload: HostReadinessPayload) => void) | null = null;
    const handshakePromise = startHostReadinessHandshake({
      attemptMs: 200,
      maxAttempts: 3,
      slowHintGraceMs: 100,
      subscribe: async (handler) => {
        emitEvent = handler;
        return () => {
          emitEvent = null;
        };
      },
      // Simulate an initial query whose callback is lost (never resolves).
      queryReadiness: () => new Promise<HostReadinessPayload>(() => {}),
    });

    await new Promise((r) => setTimeout(r, 15));
    assert.ok(emitEvent, 'subscriber must be attached before first query');
    emitEvent?.({
      generation: 2,
      ipcReady: true,
      pathsReady: true,
      configReady: true,
      maaState: 'ready',
      dataDir: '/data/fgaa',
    });

    const snap = await handshakePromise;
    assert.equal(snap.generation, 2);
    assert.equal(canExecuteAutomation(useHostReadinessStore.getState()), true);

    // Late stale-generation signal must be dropped without regressing readiness.
    const accepted = useHostReadinessStore.getState().applySnapshot({
      generation: 1,
      ipcReady: true,
      pathsReady: false,
      configReady: false,
      maaState: 'error',
      maaError: 'stale error',
    });
    assert.equal(accepted, false);
    assert.equal(useHostReadinessStore.getState().staleSignalsDropped, 1);
    assert.equal(useHostReadinessStore.getState().pathsReady, true);
    assert.equal(useHostReadinessStore.getState().maaState, 'ready');
  });

  it('lost initial callback recovers via bounded fallback query and handles offline/missing Maa safely', async () => {
    let calls = 0;
    const handshakePromise = startHostReadinessHandshake({
      attemptMs: 20,
      maxAttempts: 6,
      slowHintGraceMs: 200,
      subscribe: async () => () => {},
      queryReadiness: async () => {
        calls += 1;
        if (calls === 1) {
          // Simulate lost callback (hangs past attemptMs)
          return new Promise<HostReadinessPayload>(() => {});
        }
        if (calls === 2) {
          throw new Error('IPC not ready yet');
        }
        return {
          generation: 1,
          ipcReady: true,
          pathsReady: true,
          configReady: true,
          maaState: 'missing',
          maaError: 'MaaFramework library not found',
          dataDir: '/data/fgaa',
        };
      },
    });

    const snap = await handshakePromise;
    assert.equal(calls, 3);
    assert.equal(snap.pathsReady, true);
    assert.equal(snap.maaState, 'missing');
    // Read-only / local pages are unlocked (pathsReady=true), while execution is strictly blocked!
    assert.equal(useHostReadinessStore.getState().pathsReady, true);
    assert.equal(canExecuteAutomation(useHostReadinessStore.getState()), false);
  });

  it('surfaces real host pathsError immediately and allows localized retry recovery', async () => {
    let fail = true;
    await assert.rejects(
      startHostReadinessHandshake({
        attemptMs: 30,
        maxAttempts: 3,
        slowHintGraceMs: 500,
        queryReadiness: async () => {
          if (fail) {
            return {
              generation: 1,
              ipcReady: true,
              pathsReady: false,
              configReady: false,
              maaState: 'not_loaded',
              pathsError: 'Storage permission denied',
            };
          }
          return {
            generation: 2,
            ipcReady: true,
            pathsReady: true,
            configReady: true,
            maaState: 'ready',
            dataDir: '/data/fgaa',
          };
        },
      }),
      /Storage permission denied/,
    );
    assert.equal(useHostReadinessStore.getState().hostError, 'Storage permission denied');
    assert.equal(useHostReadinessStore.getState().slowConnecting, false);
    assert.equal(canExecuteAutomation(useHostReadinessStore.getState()), false);

    fail = false;
    const retry = retryHostReadinessHandshake();
    assert.ok(retry);
    const recovered = await retry;
    assert.equal(recovered.pathsReady, true);
    assert.equal(useHostReadinessStore.getState().hostError, null);
    assert.equal(canExecuteAutomation(useHostReadinessStore.getState()), true);
  });

  it('C5 scheduling: defaults immediate on chaldea, idle on automation, and boosts immediately on warmup', () => {
    assert.deepEqual(resolveStartupScheduleConfig('chaldea'), {
      chaldeaPreload: 'immediate',
      maaPreload: 'defer',
    });
    assert.deepEqual(resolveStartupScheduleConfig('automation'), {
      chaldeaPreload: 'idle',
      maaPreload: 'defer',
    });

    useShellNavigationStore.setState({ chaldeaWarmupRequested: false });
    assert.equal(useShellNavigationStore.getState().chaldeaWarmupRequested, false);
    useShellNavigationStore.getState().requestChaldeaWarmup();
    assert.equal(useShellNavigationStore.getState().chaldeaWarmupRequested, true);
  });
});
