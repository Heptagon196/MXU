import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectOverlayPresets } from '../src/fgaa/overlayPresets.ts';
import { createFgaInterface, fgaTaskOverride, taskOptionKey } from '../src/fgaa/taskInterface.ts';
import type { Instance, SelectedTask } from '../src/types/interface.ts';

const task = (mode: string): SelectedTask => ({ id: 'same-task-id', taskName: `FGAA.${mode}`,
  enabled: false, expanded: false, optionValues: {} });
const config = (id: string, selected: SelectedTask): Instance => ({ id, name: id,
  isRunning: false, selectedTasks: [selected] });
const translate = (key: string) => key;

test('all configurations launch immutable task options through the one Android connection', () => {
  const first = task('FP');
  first.optionValues[taskOptionKey('FP', 'should_fp_limit')] = { type: 'switch', value: true };
  first.optionValues[taskOptionKey('FP', 'fp_limit')] = { type: 'input', values: { value: '5' } };
  const second = task('FP');
  second.customName = '友情点数';
  second.optionValues[taskOptionKey('FP', 'should_fp_limit')] = { type: 'switch', value: true };
  second.optionValues[taskOptionKey('FP', 'fp_limit')] = { type: 'input', values: { value: '9' } };
  const instances = [config('home', first), config('other', second)];
  const result = collectOverlayPresets(instances, 'home', createFgaInterface(), fgaTaskOverride, translate);
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(item => item.id), ['home/same-task-id', 'other/same-task-id']);
  assert.deepEqual(result.map(item => item.instanceId), ['home', 'home']);
  assert.deepEqual(result.map(item => item.selectedTaskId), ['same-task-id', null]);
  assert.equal(result[1].label, 'other · 友情点数');
  const params = result.map(item => JSON.parse(item.pipelineOverride)[0].FGAA_FP.custom_action_param);
  assert.deepEqual(params.map(item => item.launcher.fp_limit), [5, 9]);
  second.optionValues[taskOptionKey('FP', 'fp_limit')] = { type: 'input', values: { value: '15' } };
  assert.equal(JSON.parse(result[1].pipelineOverride)[0].FGAA_FP.custom_action_param.launcher.fp_limit, 9);
  assert.equal(first.enabled, false); // Manual overlay selection does not rewrite queue selection.
});

test('removed shared connection exposes nothing; incomplete tasks cannot hide valid presets', () => {
  const instances = [config('home', task('StartGame')), config('incomplete', task('Battle'))];
  const project = createFgaInterface();
  for (const owner of [null, 'deleted'])
    assert.deepEqual(collectOverlayPresets(instances, owner, project, fgaTaskOverride, translate), []);
  assert.deepEqual(collectOverlayPresets(instances, 'home', project, fgaTaskOverride, translate).map(item => item.id),
    ['home/same-task-id']);
});
