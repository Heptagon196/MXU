import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectOverlayLaunchers } from '../src/fgaa/overlayLaunchers.ts';
import { createFgaInterface } from '../src/fgaa/taskInterface.ts';
import { globalDefaults } from '../src/fgaa/globalSettings.ts';
import type { BattleLibrary } from '../src/fgaa/battleLibrary.ts';

test('current-page launchers use saved battle data, correct server, and original FGA defaults', () => {
  const library: BattleLibrary = { version: 1, entries: [
    { id: 'cn', data: { autoskill_name: '国服配置', battle_config_server: 'Cn', autoskill_cmd: 'a1' } },
    { id: 'jp', data: { autoskill_name: '日服配置', battle_config_server: 'Jp', autoskill_cmd: 'b2' } },
  ] };
  const before = JSON.stringify(library);
  const result = collectOverlayLaunchers(createFgaInterface(), library, globalDefaults, key => key);
  assert.deepEqual(result.filter(t => t.mode === 'Battle').map(t => [t.server, t.label]),
    [['Cn', '国服配置'], ['Jp', '日服配置'], ['Jp BFGO', '日服配置']]);
  const battle = result.find(t => t.mode === 'Battle' && t.server === 'Cn')!;
  const parameter = JSON.parse(battle.pipelineOverride)[0].FGAA_Battle.custom_action_param;
  assert.equal(parameter.battleConfig.autoskill_cmd, 'a1');
  assert.equal(parameter.launcher.navigate_quest, false);
  assert.ok(!battle.fields.some(f => ['battle_config', 'navigate_quest'].includes(f.key)));
  assert.ok(battle.fields.some(f => f.key === 'limit_runs' && f.min === 1));
  assert.ok(result.some(t => t.mode === 'ServantLevel' && t.fields.length === 3));
  assert.ok(!result.some(t => t.mode === 'Navigate'));
  assert.equal(JSON.stringify(library), before);
});

test('SQ visibility follows global setting and empty library still offers non-battle functions', () => {
  const library: BattleLibrary = { version: 1, entries: [{ id: 'cn', data: { battle_config_server: 'Cn' } }] };
  for (const hidden of [true, false]) {
    const templates = collectOverlayLaunchers(createFgaInterface(), library,
      { ...globalDefaults, hide_sq_in_ap_resources: hidden }, key => key);
    const field = templates.find(t => t.mode === 'Battle' && t.server === 'Cn')!.fields.find(f => f.key === 'refill_resource')!;
    assert.equal(field.choices!.some(c => c.value === 'SQ'), !hidden);
  }
  const empty = collectOverlayLaunchers(createFgaInterface(), { version: 1, entries: [] }, globalDefaults, key => key);
  assert.ok(!empty.some(t => t.mode === 'Battle'));
  assert.ok(empty.some(t => t.mode === 'FP'));
});
