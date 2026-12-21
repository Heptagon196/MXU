import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFgaInterface,
  withBattleChoices,
  fgaTaskOverride,
  taskOptionKey,
  launcherDefaults,
} from '../src/fgaa/taskInterface.ts';
import type { SelectedTask } from '../src/types/interface.ts';

const task = (mode: string): SelectedTask => ({
  id: 'task-1',
  taskName: `FGAA.${mode}`,
  enabled: true,
  expanded: true,
  optionValues: {},
});
test('FGA and navigation modes expose launch values as per-task options while server lives in outer resource', () => {
  const pi = createFgaInterface();
  assert.equal(pi.task.length, 9);
  assert.deepEqual(
    pi.resource.map((r) => r.name),
    ['Cn', 'Jp', 'Jp BFGO', 'En', 'En BFGO', 'Tw', 'Kr'],
  );
  const startGameDef = pi.task.find((entry) => entry.name === 'FGAA.StartGame');
  assert.equal(startGameDef?.entry, 'FGAA_StartGame');
  assert.deepEqual(startGameDef?.option, [taskOptionKey('StartGame', 'package')]);
  assert.deepEqual(JSON.parse(fgaTaskOverride(task('StartGame'), pi)), [
    { FGAA_StartGame: { package: 'com.bilibili.fatego' } },
  ]);
  assert.deepEqual(
    JSON.parse(fgaTaskOverride(task('StartGame'), pi, undefined, undefined, undefined, 'Jp')),
    [{ FGAA_StartGame: { package: 'com.aniplex.fategrandorder', next: ['FGAA_Login_Jp_Entry'] } }],
  );
  assert.deepEqual(
    JSON.parse(fgaTaskOverride(task('StartGame'), pi, undefined, undefined, undefined, 'Jp BFGO')),
    [{ FGAA_StartGame: { package: 'io.rayshift.betterfgo', next: ['FGAA_Login_Jp_Entry'] } }],
  );
  assert.deepEqual(
    JSON.parse(fgaTaskOverride(task('StartGame'), pi, undefined, undefined, undefined, 'En')),
    [{ FGAA_StartGame: { package: 'com.aniplex.fategrandorder.en', next: ['FGAA_Login_En_Entry'] } }],
  );
  const customPkgTask = task('StartGame');
  customPkgTask.optionValues[taskOptionKey('StartGame', 'package')] = {
    type: 'input',
    values: { value: 'com.bilibili.fgo.mi' },
  };
  assert.deepEqual(JSON.parse(fgaTaskOverride(customPkgTask, pi, undefined, undefined, undefined, 'Cn')), [
    { FGAA_StartGame: { package: 'com.bilibili.fgo.mi' } },
  ]);
  assert.equal(pi.global_option, undefined);
  for (const mode of Object.keys(launcherDefaults)) {
    const taskDef = pi.task.find((entry) => entry.name === `FGAA.${mode}`);
    assert.ok(!(taskDef?.option ?? []).includes(taskOptionKey(mode, 'server')));
    for (const field of Object.keys(launcherDefaults[mode]))
      assert.ok(pi.option?.[taskOptionKey(mode, field)]);
    if (mode !== 'Battle' && mode !== 'Navigate')
      assert.equal(
        JSON.parse(fgaTaskOverride(task(mode), pi))[0][`FGAA_${mode}`].custom_action_param.mode,
        mode,
      );
  }
  assert.ok(!pi.task[0].option!.includes(taskOptionKey('Battle', 'limit_runs')));
  const limit = pi.option![taskOptionKey('Battle', 'should_limit_runs')];
  assert.equal(limit.type, 'switch');
  if (limit.type === 'switch')
    assert.deepEqual(limit.cases[1].option, [taskOptionKey('Battle', 'limit_runs')]);
});

test('navigation snapshots require explicit matching region and phase and preserve saved target', () => {
  const pi = createFgaInterface();
  const selected = task('Navigate');
  assert.throws(() => fgaTaskOverride(selected, pi), /quest and phase/);
  const target = { version: 1, region: 'cn', dataVersion: 1792854400, quest: { id: 93000001, phase: 3 }, extension: { keep: true } };
  const set = (value: unknown) => selected.optionValues[taskOptionKey('Navigate', 'quest_config')] = {
    type: 'input', values: { value: JSON.stringify(value) },
  };
  set(target);
  const result = JSON.parse(fgaTaskOverride(selected, pi))[0].FGAA_Navigate.custom_action_param;
  assert.equal(result.mode, 'Navigate');
  assert.deepEqual(result.battleConfig.fgaa_chaldea, target);
  target.quest.phase = 1;
  assert.equal(result.battleConfig.fgaa_chaldea.quest.phase, 3);
  set({ ...target, quest: { id: 93000001, phase: null } });
  assert.throws(() => fgaTaskOverride(selected, pi), /quest and phase/);
  set({ ...target, region: 'jp' });
  assert.throws(() => fgaTaskOverride(selected, pi), /region/);
});
test('one full task snapshot retains independent launcher fields and battle data', () => {
  const pi = withBattleChoices(createFgaInterface(), {
    version: 1,
    entries: [
      {
        id: 'battle-1',
        data: { autoskill_name: 'test', autoskill_cmd: 'a1', battle_config_server: 'Cn' },
      },
    ],
  });
  const first = task('Battle');
  first.optionValues[taskOptionKey('Battle', 'battle_config')] = {
    type: 'select',
    caseName: 'battle-1',
  };
  first.optionValues[taskOptionKey('Battle', 'refill_count')] = {
    type: 'input',
    values: { value: '5' },
  };
  first.optionValues[taskOptionKey('Battle', 'should_limit_runs')] = {
    type: 'switch',
    value: true,
  };
  first.optionValues[taskOptionKey('Battle', 'limit_runs')] = {
    type: 'input',
    values: { value: '12' },
  };
  const copy = structuredClone(first);
  copy.id = 'task-2';
  copy.optionValues[taskOptionKey('Battle', 'limit_runs')] = {
    type: 'input',
    values: { value: '30' },
  };
  const output = JSON.parse(fgaTaskOverride(first, pi));
  assert.equal(output.length, 1);
  const request = output[0].FGAA_Battle.custom_action_param;
  assert.equal(request.launcher.refill_count, 5);
  assert.equal(request.launcher.limit_runs, 12);
  assert.equal(request.launcher.should_limit_runs, true);
  assert.equal(request.battleConfig.autoskill_cmd, 'a1');
  // Deleting the library entry must invalidate future runs even if PI choices
  // still contain the old configuration. An already captured request is stable.
  assert.throws(
    () => fgaTaskOverride(first, pi, undefined, { version: 1, entries: [] }),
    /existing FGA battle configuration/,
  );
  assert.equal(request.battleConfig.autoskill_cmd, 'a1');
  assert.deepEqual(first.optionValues[taskOptionKey('Battle', 'battle_config')], {
    type: 'select', caseName: 'battle-1',
  });
  assert.equal(
    JSON.parse(fgaTaskOverride(copy, pi))[0].FGAA_Battle.custom_action_param.launcher.limit_runs,
    30,
  );
  assert.throws(
    () => fgaTaskOverride(first, pi, undefined, undefined, undefined, 'Jp'),
    /server/,
  );
  first.optionValues[taskOptionKey('Battle', 'server')] = { type: 'select', caseName: 'Jp' };
  assert.throws(() => fgaTaskOverride(first, pi), /server/);
});
test('missing configs and malformed launch numbers fail before execution', () => {
  assert.throws(() => fgaTaskOverride(task('Battle'), createFgaInterface()), /configuration/);
  const fp = task('FP');
  for (const value of ['0', '1000', '1.5', '', 'NaN']) {
    fp.optionValues[taskOptionKey('FP', 'fp_limit')] = { type: 'input', values: { value } };
    assert.throws(() => fgaTaskOverride(fp, createFgaInterface()));
  }
});
