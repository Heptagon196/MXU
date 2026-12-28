import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRuntimeEvent, parseRuntimeEvent } from '../../src/fgaa/runtimeEvents.ts';

const RUN_ID = '550e8400-e29b-41d4-a716-446655440000';
const TIME = '2026-12-26T20:10:00.000Z';

test('parseRuntimeEvent accepts resourceConsumption events with optional launchId and validates non-negative ints', () => {
  const withLaunchId = parseRuntimeEvent(
    JSON.stringify({
      protocol: 1,
      event: 'resourceConsumption',
      runId: RUN_ID,
      nativeTaskId: 123,
      sequence: 2,
      time: TIME,
      launchId: 'ovl-550e8400-e29b-41d4-a716-446655440000',
      payload: {
        runId: RUN_ID,
        launchId: 'ovl-550e8400-e29b-41d4-a716-446655440000',
        mode: 'Battle',
        server: 'Cn',
        refills: 2,
        completedRuns: 7,
        materials: 13,
        ceDrops: 2,
        fpSummons: 0,
      },
    }),
  );
  assert.ok(withLaunchId);
  assert.equal(withLaunchId.event, 'resourceConsumption');
  assert.equal(withLaunchId.launchId, 'ovl-550e8400-e29b-41d4-a716-446655440000');

  const withoutLaunchId = parseRuntimeEvent(
    JSON.stringify({
      protocol: 1,
      event: 'resourceConsumption',
      runId: RUN_ID,
      nativeTaskId: 123,
      sequence: 3,
      time: TIME,
      payload: {
        runId: RUN_ID,
        mode: 'FP',
        server: 'Jp',
        refills: 0,
        completedRuns: 0,
        materials: 0,
        ceDrops: 0,
        fpSummons: 8,
      },
    }),
  );
  assert.ok(withoutLaunchId);
  assert.equal(withoutLaunchId.event, 'resourceConsumption');

  // Negative or missing counter is rejected.
  const negative = parseRuntimeEvent(
    JSON.stringify({
      protocol: 1,
      event: 'resourceConsumption',
      runId: RUN_ID,
      nativeTaskId: 123,
      sequence: 2,
      time: TIME,
      payload: {
        refills: -1,
        completedRuns: 0,
        materials: 0,
        ceDrops: 0,
        fpSummons: 0,
      },
    }),
  );
  assert.equal(negative, null);
});

test('applyRuntimeEvent preserves contiguous sequence without flagging incomplete on resourceConsumption', () => {
  const started = parseRuntimeEvent(
    JSON.stringify({
      protocol: 1,
      event: 'started',
      runId: RUN_ID,
      nativeTaskId: 42,
      sequence: 1,
      time: TIME,
      launchId: 'ovl-test-1',
      payload: { taskId: 'Cn/Battle/1', mode: 'Battle', launchId: 'ovl-test-1' },
    }),
  )!;
  const consumption1 = parseRuntimeEvent(
    JSON.stringify({
      protocol: 1,
      event: 'resourceConsumption',
      runId: RUN_ID,
      nativeTaskId: 42,
      sequence: 2,
      time: TIME,
      launchId: 'ovl-test-1',
      payload: {
        runId: RUN_ID,
        launchId: 'ovl-test-1',
        mode: 'Battle',
        server: 'Cn',
        refills: 1,
        completedRuns: 0,
        materials: 0,
        ceDrops: 0,
        fpSummons: 0,
      },
    }),
  )!;
  const consumption2 = parseRuntimeEvent(
    JSON.stringify({
      protocol: 1,
      event: 'resourceConsumption',
      runId: RUN_ID,
      nativeTaskId: 42,
      sequence: 3,
      time: TIME,
      launchId: 'ovl-test-1',
      payload: {
        runId: RUN_ID,
        launchId: 'ovl-test-1',
        mode: 'Battle',
        server: 'Cn',
        refills: 1,
        completedRuns: 1,
        materials: 3,
        ceDrops: 2,
        fpSummons: 0,
      },
    }),
  )!;
  const finished = parseRuntimeEvent(
    JSON.stringify({
      protocol: 1,
      event: 'finished',
      runId: RUN_ID,
      nativeTaskId: 42,
      sequence: 4,
      time: TIME,
      launchId: 'ovl-test-1',
      payload: {
        status: 'completed',
        reason: 'run_limit',
        details: { runs: 1 },
        launchId: 'ovl-test-1',
      },
    }),
  )!;

  let runs = applyRuntimeEvent([], started);
  runs = applyRuntimeEvent(runs, consumption1);
  runs = applyRuntimeEvent(runs, consumption2);
  runs = applyRuntimeEvent(runs, finished);

  assert.equal(runs.length, 1);
  assert.equal(runs[0].sequence, 4);
  assert.equal(runs[0].incomplete, false);
  assert.equal(runs[0].status, 'completed');
  assert.equal(runs[0].reason, 'run_limit');
});
