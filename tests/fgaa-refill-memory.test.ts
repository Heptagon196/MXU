import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRefillMemory, updateRefillMemory } from '../src/fgaa/refillMemory.ts';
import {
  createFgaInterface,
  fgaTaskOverride,
  withBattleChoices,
  taskOptionKey,
} from '../src/fgaa/taskInterface.ts';
import type { SelectedTask } from '../src/types/interface.ts';

const resource = taskOptionKey('Battle', 'refill_resource');
const count = taskOptionKey('Battle', 'refill_count');
const select = (task: SelectedTask, name: string) =>
  updateRefillMemory(task, resource, { type: 'select', caseName: name });
const number = (task: SelectedTask, value: string) =>
  updateRefillMemory(task, count, { type: 'input', values: { value } });
const empty = (): SelectedTask => ({
  id: '1',
  taskName: 'FGAA.Battle',
  enabled: true,
  expanded: true,
  optionValues: {},
});
const read = (task: SelectedTask) => task.optionValues[count];

test('resource counts survive switching, deselection and serialization without leaking across copies', () => {
  let task = number(select(empty(), 'Gold'), '4');
  task = number(select(task, 'Silver'), '7');
  assert.deepEqual(read(select(task, 'Gold')), { type: 'input', values: { value: '4' } });
  const restored = JSON.parse(JSON.stringify(select(task, 'none')));
  assert.deepEqual(read(select(restored, 'Silver')), { type: 'input', values: { value: '7' } });
  const copy = number(select({ ...restored, id: '2' }, 'Gold'), '9');
  assert.equal(copy.fgaaRefillCounts?.Gold, '9');
  assert.equal(restored.fgaaRefillCounts.Gold, '4');
  assert.deepEqual(read(select(empty(), 'Silver')), { type: 'input', values: { value: '0' } });
});

test('legacy current counts are preserved and malformed memory cannot select extra resources', () => {
  const legacy = empty();
  legacy.optionValues[count] = { type: 'input', values: { value: '12' } };
  assert.equal(select(legacy, 'Gold').fgaaRefillCounts?.Gold, '12');
  legacy.optionValues[resource] = { type: 'select', caseName: 'Copper' };
  const switched = select(legacy, 'Silver');
  assert.equal(switched.fgaaRefillCounts?.Copper, '12');
  assert.equal(switched.fgaaRefillCounts?.Silver, '0');
  assert.deepEqual(readRefillMemory({ Gold: '4', Silver: null, SQ: 5, unknown: '8' }), {
    Gold: '4',
  });
});

test('run snapshot includes only the selected resource count', () => {
  const pi = withBattleChoices(createFgaInterface(), {
    version: 1,
    entries: [{ id: 'battle', data: { autoskill_name: 'test', autoskill_cmd: 'a1' } }],
  });
  let task = number(select(empty(), 'Gold'), '4');
  task = number(select(task, 'Silver'), '7');
  task.optionValues[taskOptionKey('Battle', 'battle_config')] = {
    type: 'select',
    caseName: 'battle',
  };
  const snapshot = fgaTaskOverride(select(task, 'Gold'), pi);
  const launcher = JSON.parse(snapshot)[0].FGAA_Battle.custom_action_param.launcher;
  assert.equal(launcher.refill_resource, 'Gold');
  assert.equal(launcher.refill_count, 4);
  assert.ok(!snapshot.includes('fgaaRefillCounts'));
  assert.ok(!snapshot.includes('Silver'));
});
