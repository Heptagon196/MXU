import i18next from 'i18next';
import {
  incrementNativeHostLateResponse,
  markStartup,
  recordNativeHostProbeStats,
  type NativeHostProbeStats,
} from './startupMetrics';

/** Only probe a read-only command: a lost startup callback is safe to retry. */
export async function waitForNativeHost(
  probe: () => Promise<string>,
  attemptMs = 120,
  attempts = 80,
  onStats?: (stats: NativeHostProbeStats) => void,
): Promise<void> {
  const probeStart = performance.now();
  markStartup('native_host_probe_start', { detail: { attemptMs, maxAttempts: attempts } });
  let timeouts = 0;
  let errors = 0;
  let lateResponses = 0;
  let completedAttempts = 0;
  let settled = false;

  const publishStats = (succeeded: boolean) => {
    const stats: NativeHostProbeStats = {
      attempts: completedAttempts,
      timeouts,
      errors,
      lateResponses,
      succeeded,
      elapsedMs: Math.round((performance.now() - probeStart) * 100) / 100,
    };
    recordNativeHostProbeStats(stats);
    onStats?.(stats);
  };

  for (let attempt = 0; attempt < attempts; attempt++) {
    completedAttempts = attempt + 1;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const probePromise = probe().then(
        (value) => {
          if (timedOut) {
            lateResponses += 1;
            if (settled) {
              incrementNativeHostLateResponse();
            }
          }
          return value;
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
      // Prevent unhandled rejection if a timed-out probe later rejects after we moved on.
      void probePromise.catch(() => {});

      const path = await Promise.race([
        probePromise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, attemptMs);
        }),
      ]);
      if (path) {
        settled = true;
        publishStats(true);
        return;
      }
      if (timedOut) {
        timeouts += 1;
      }
    } catch {
      errors += 1;
      // Setup may not yet have published the application directories.
    } finally {
      clearTimeout(timer);
    }
    const remaining = attemptMs - (Date.now() - started);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  }
  settled = true;
  publishStats(false);
  throw new Error(
    i18next.isInitialized
      ? i18next.t('shell.nativeHostTimeout', {
          ns: 'fgaa',
          defaultValue: 'Native host startup timed out. Please retry.',
        })
      : 'Native host startup timed out. Please retry.',
  );
}
