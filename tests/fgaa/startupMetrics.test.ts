import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { waitForNativeHost } from '../../src/fgaa/nativeStartup';
import {
  getStartupBootId,
  getStartupMetricsSnapshot,
  markStartup,
  recordChaldeaMetric,
  resetStartupMetricsForTests,
} from '../../src/fgaa/startupMetrics';

describe('startupMetrics and waitForNativeHost instrumentation', () => {
  beforeEach(() => {
    resetStartupMetricsForTests();
  });

  it('records probe attempts, errors, timeouts, and late responses without failing', async () => {
    let call = 0;
    let resolveSlowProbe: ((value: string) => void) | undefined;

    await waitForNativeHost(
      () => {
        call += 1;
        if (call === 1) {
          return Promise.reject(new Error('not ready'));
        }
        if (call === 2) {
          return new Promise<string>((resolve) => {
            resolveSlowProbe = resolve;
          });
        }
        return Promise.resolve('/data/user/0/io.github.heptagon196.fgaa/files');
      },
      15,
      10,
    );

    const beforeLate = getStartupMetricsSnapshot();
    assert.ok(beforeLate.nativeProbe);
    assert.equal(beforeLate.nativeProbe.attempts, 3);
    assert.equal(beforeLate.nativeProbe.errors, 1);
    assert.equal(beforeLate.nativeProbe.timeouts, 1);
    assert.equal(beforeLate.nativeProbe.succeeded, true);

    resolveSlowProbe?.('/late/path');
    await Promise.resolve();
    await Promise.resolve();

    const afterLate = getStartupMetricsSnapshot();
    assert.equal(afterLate.nativeProbe?.lateResponses, 1);
    assert.equal(
      afterLate.marks.some((m) => m.phase === 'native_host_probe_late_response'),
      true,
    );
  });

  it('correlates Chaldea metrics by bootId and ignores mismatched bootIds', () => {
    const bootId = getStartupBootId();
    markStartup('first_js', { once: true });
    markStartup('first_js', { once: true });
    recordChaldeaMetric({
      phase: 'flutter_first_frame',
      bootId,
      chaldeaElapsedMs: 123.4,
    });
    recordChaldeaMetric({
      phase: 'stale_metric',
      bootId: 'boot-other-session',
      chaldeaElapsedMs: 50,
    });

    const snap = getStartupMetricsSnapshot();
    assert.equal(snap.marks.filter((m) => m.phase === 'first_js').length, 1);
    assert.equal(
      snap.marks.some((m) => m.source === 'chaldea' && m.phase === 'flutter_first_frame'),
      true,
    );
    assert.equal(
      snap.marks.some((m) => m.phase === 'stale_metric'),
      false,
    );
  });
});
