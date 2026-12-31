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
  assert.equal(pi.task.length, 10);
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
test('FGAA.ClaimMailbox exposes claim_exchange_tickets switch defaulting to false and supports toggling on', () => {
  const pi = createFgaInterface();
  const def = pi.task.find((entry) => entry.name === 'FGAA.ClaimMailbox');
  assert.ok(def, 'missing FGAA.ClaimMailbox task definition');
  assert.equal(def.entry, 'FGAA_ClaimMailbox');
  assert.equal(def.label, '$tasks.modes.ClaimMailbox');
  assert.equal(def.description, '$tasks.claimMailboxDetail');
  assert.deepEqual(def.group, ['utility']);
  assert.deepEqual(def.option, [taskOptionKey('ClaimMailbox', 'claim_exchange_tickets')]);

  const opt = pi.option?.[taskOptionKey('ClaimMailbox', 'claim_exchange_tickets')];
  assert.ok(opt && opt.type === 'switch', 'claim_exchange_tickets must be a switch option');
  assert.equal(opt.default_case, 'No');

  // Default (OFF): claim_exchange_tickets is false
  const defaultTask = task('ClaimMailbox');
  const defaultOut = JSON.parse(fgaTaskOverride(defaultTask, pi, undefined, undefined, undefined, 'Cn'));
  assert.equal(defaultOut.length, 1);
  assert.equal(defaultOut[0].FGAA_ClaimMailbox.custom_action, 'FGAA_RUN');
  assert.equal(defaultOut[0].FGAA_ClaimMailbox.custom_action_param.mode, 'ClaimMailbox');
  assert.equal(defaultOut[0].FGAA_ClaimMailbox.custom_action_param.server, 'Cn');
  assert.deepEqual(defaultOut[0].FGAA_ClaimMailbox.custom_action_param.launcher, {
    claim_exchange_tickets: false,
  });

  // Toggled ON: claim_exchange_tickets is true
  const enabledTask = task('ClaimMailbox');
  enabledTask.optionValues[taskOptionKey('ClaimMailbox', 'claim_exchange_tickets')] = {
    type: 'switch',
    value: true,
  };
  const enabledOut = JSON.parse(fgaTaskOverride(enabledTask, pi, undefined, undefined, undefined, 'Jp'));
  assert.equal(enabledOut[0].FGAA_ClaimMailbox.custom_action_param.server, 'Jp');
  assert.deepEqual(enabledOut[0].FGAA_ClaimMailbox.custom_action_param.launcher, {
    claim_exchange_tickets: true,
  });
});

test('missing configs and malformed launch numbers fail before execution', () => {
  assert.throws(() => fgaTaskOverride(task('Battle'), createFgaInterface()), /configuration/);
  const fp = task('FP');
  for (const value of ['0', '1000', '1.5', '', 'NaN']) {
    fp.optionValues[taskOptionKey('FP', 'fp_limit')] = { type: 'input', values: { value } };
    assert.throws(() => fgaTaskOverride(fp, createFgaInterface()));
  }
});

test('FP linkage, pure-MAA CEBomb, and ServantLevel with Chaldea target Servant & Grail serialize cleanly', () => {
  const pi = createFgaInterface();
  const fp = task('FP');
  fp.optionValues[taskOptionKey('FP', 'fp_auto_ce_bomb')] = { type: 'switch', value: true };
  fp.optionValues[taskOptionKey('FP', 'fp_ce_bomb_target_rarity')] = { type: 'input', values: { value: '2' } };
  fp.optionValues[taskOptionKey('FP', 'fp_auto_servant_level')] = { type: 'switch', value: true };
  fp.optionValues[taskOptionKey('FP', 'fp_target_servant_id')] = { type: 'input', values: { value: '106500' } };
  fp.optionValues[taskOptionKey('FP', 'fp_target_servant_name')] = { type: 'input', values: { value: '领主洛格雷丝' } };
  fp.optionValues[taskOptionKey('FP', 'fp_servant_target_level')] = { type: 'input', values: { value: '120' } };
  fp.optionValues[taskOptionKey('FP', 'fp_servant_grail_mode')] = { type: 'select', caseName: 'perform' };
  fp.optionValues[taskOptionKey('FP', 'fp_servant_max_grails')] = { type: 'input', values: { value: '5' } };

  const fpOut = JSON.parse(fgaTaskOverride(fp, pi, undefined, undefined, undefined, 'Cn'))[0].FGAA_FP.custom_action_param;
  assert.equal(fpOut.mode, 'FP');
  assert.equal(fpOut.launcher.fp_auto_ce_bomb, true);
  assert.equal(fpOut.launcher.fp_ce_bomb_target_rarity, 2);
  assert.equal(fpOut.launcher.fp_auto_servant_level, true);
  assert.equal(fpOut.launcher.fp_target_servant_id, 106500);
  assert.equal(fpOut.launcher.fp_target_servant_name, '领主洛格雷丝');
  assert.equal(fpOut.launcher.fp_servant_target_level, 120);
  assert.equal(fpOut.launcher.fp_servant_grail_mode, 'perform');
  assert.equal(fpOut.launcher.fp_servant_max_grails, 5);

  const svt = task('ServantLevel');
  svt.optionValues[taskOptionKey('ServantLevel', 'level_target_servant_id')] = { type: 'input', values: { value: '106500' } };
  svt.optionValues[taskOptionKey('ServantLevel', 'level_target_servant_name')] = { type: 'input', values: { value: '领主洛格雷丝' } };
  svt.optionValues[taskOptionKey('ServantLevel', 'level_target_level')] = { type: 'input', values: { value: '120' } };
  svt.optionValues[taskOptionKey('ServantLevel', 'level_redirect_servant_grail')] = { type: 'switch', value: true };
  svt.optionValues[taskOptionKey('ServantLevel', 'level_perform_servant_grail')] = { type: 'switch', value: true };
  svt.optionValues[taskOptionKey('ServantLevel', 'level_max_grails')] = { type: 'input', values: { value: '5' } };

  const svtOut = JSON.parse(fgaTaskOverride(svt, pi, undefined, undefined, undefined, 'Cn'))[0].FGAA_ServantLevel.custom_action_param;
  assert.equal(svtOut.mode, 'ServantLevel');
  assert.equal(svtOut.launcher.level_target_servant_id, 106500);
  assert.equal(svtOut.launcher.level_perform_servant_grail, true);
  assert.equal(svtOut.launcher.level_max_grails, 5);
});
