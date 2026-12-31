import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeStartupInstances } from '../src/utils/presetInitialization.ts';
import type { PresetItem } from '../src/types/interface.ts';

const here = dirname(fileURLToPath(import.meta.url));

function createHarness(options: {
  initialInstances?: Array<{ id: string; name: string }>;
  activeInstanceId?: string | null;
  presetInitialized?: boolean;
}) {
  const instances = [...(options.initialInstances ?? [])];
  let activeInstanceId: string | null =
    options.activeInstanceId !== undefined
      ? options.activeInstanceId
      : (instances[0]?.id ?? null);
  let presetInitialized = options.presetInitialized ?? false;
  let seq = 0;

  const createdCalls: Array<{ id: string; name: string; skipDefaultTasks?: boolean }> = [];
  const appliedPresets: Array<{ instanceId: string; presetName: string }> = [];
  const activeChanges: string[] = [];
  const presetInitChanges: boolean[] = [];

  return {
    get instances() {
      return instances;
    },
    get activeInstanceId() {
      return activeInstanceId;
    },
    get presetInitialized() {
      return presetInitialized;
    },
    createdCalls,
    appliedPresets,
    activeChanges,
    presetInitChanges,
    run(presets: readonly PresetItem[] | undefined) {
      return initializeStartupInstances({
        existingInstanceCount: instances.length,
        presets,
        presetInitialized,
        defaultInstanceName: '配置 1',
        resolveLabel: (preset) => preset.label || preset.name,
        createInstance: (name, skipDefaultTasks) => {
          seq += 1;
          const id = `created-${seq}`;
          instances.push({ id, name });
          createdCalls.push({ id, name, skipDefaultTasks });
          return id;
        },
        applyPreset: (instanceId, presetName) => {
          appliedPresets.push({ instanceId, presetName });
        },
        setActiveInstance: (instanceId) => {
          activeInstanceId = instanceId;
          activeChanges.push(instanceId);
        },
        setPresetInitialized: (value) => {
          presetInitialized = value;
          presetInitChanges.push(value);
        },
      });
    },
  };
}

test('空白初次启动且存在默认 preset 时创建预设 Tab 并激活首个预设页', () => {
  const harness = createHarness({ initialInstances: [], presetInitialized: false });
  const result = harness.run([
    { name: 'FGAA.Preset.Battle', label: '刷本' },
    { name: 'FGAA.Preset.Extra', label: '养成' },
  ]);

  assert.equal(result.action, 'created_presets');
  assert.deepEqual(result.createdInstanceIds, ['created-1', 'created-2']);
  assert.equal(harness.instances.length, 2);
  assert.deepEqual(harness.createdCalls, [
    { id: 'created-1', name: '刷本', skipDefaultTasks: true },
    { id: 'created-2', name: '养成', skipDefaultTasks: true },
  ]);
  assert.deepEqual(harness.appliedPresets, [
    { instanceId: 'created-1', presetName: 'FGAA.Preset.Battle' },
    { instanceId: 'created-2', presetName: 'FGAA.Preset.Extra' },
  ]);
  assert.equal(harness.activeInstanceId, 'created-1');
  assert.deepEqual(harness.activeChanges, ['created-1']);
  assert.equal(harness.presetInitialized, true);
  assert.deepEqual(harness.presetInitChanges, [true]);
});

test('老用户已有实例升级启动时绝不新建重复预设 Tab 且绝不抢走活跃焦点', () => {
  const harness = createHarness({
    initialInstances: [{ id: 'existing-main', name: '国服主号' }],
    activeInstanceId: 'existing-main',
    presetInitialized: false,
  });

  const result = harness.run([{ name: 'FGAA.Preset.Battle', label: '刷本' }]);

  assert.equal(result.action, 'marked_initialized_existing');
  assert.deepEqual(result.createdInstanceIds, []);
  assert.equal(harness.instances.length, 1);
  assert.deepEqual(harness.createdCalls, []);
  assert.deepEqual(harness.appliedPresets, []);
  assert.equal(harness.activeInstanceId, 'existing-main');
  assert.deepEqual(harness.activeChanges, []);
  assert.equal(harness.presetInitialized, true);
  assert.deepEqual(harness.presetInitChanges, [true]);
});

test('已初始化且保留老用户实例再次启动时保持幂等无副作用', () => {
  const harness = createHarness({
    initialInstances: [
      { id: 'acc-1', name: '国服主号' },
      { id: 'acc-2', name: '日服小号' },
    ],
    activeInstanceId: 'acc-2',
    presetInitialized: true,
  });

  const result = harness.run([{ name: 'FGAA.Preset.Battle', label: '刷本' }]);

  assert.equal(result.action, 'noop');
  assert.deepEqual(result.createdInstanceIds, []);
  assert.equal(harness.instances.length, 2);
  assert.equal(harness.activeInstanceId, 'acc-2');
  assert.deepEqual(harness.createdCalls, []);
  assert.deepEqual(harness.activeChanges, []);
  assert.deepEqual(harness.presetInitChanges, []);
});

test('无预设或已初始化但实例被清空时回退创建默认空白实例', () => {
  const noPreset = createHarness({ initialInstances: [], presetInitialized: false });
  const r1 = noPreset.run(undefined);
  assert.equal(r1.action, 'created_default');
  assert.deepEqual(noPreset.createdCalls, [
    { id: 'created-1', name: '配置 1', skipDefaultTasks: undefined },
  ]);
  assert.equal(noPreset.presetInitialized, false);

  const clearedAfterInit = createHarness({ initialInstances: [], presetInitialized: true });
  const r2 = clearedAfterInit.run([{ name: 'FGAA.Preset.Battle', label: '刷本' }]);
  assert.equal(r2.action, 'created_default');
  assert.deepEqual(clearedAfterInit.createdCalls, [
    { id: 'created-1', name: '配置 1', skipDefaultTasks: undefined },
  ]);
  assert.deepEqual(clearedAfterInit.appliedPresets, []);
});

test('App.tsx 启动预设初始化已接入 initializeStartupInstances 防止老用户升级回归', () => {
  const appSource = readFileSync(join(here, '../src/App.tsx'), 'utf8');
  assert.match(appSource, /initializeStartupInstances\s*\(/);
  assert.match(appSource, /existingInstanceCount:\s*currentInstances\.length/);
});
