import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importFga, exportFga, updateEntry, decodeLibrary } from '../src/fgaa/battleLibrary.ts';
import { readChaldeaConfig, editChaldeaConfig, chaldeaRegionForFga } from '../src/fgaa/chaldeaConfig.ts';
import { createFgaInterface, withBattleChoices, fgaTaskOverride, taskOptionKey } from '../src/fgaa/taskInterface.ts';

test('Chaldea entity IDs, unresolved IDs and unknown fields survive copy/export/task snapshot', () => {
  const original = importFga(JSON.stringify({
    autoskill_name: 'data', autoskill_cmd: 'a1', battle_config_mat: ['Bone'],
    fgaa_chaldea: {
      version: 1, region: 'cn', dataVersion: 1793000000,
      itemIds: [6503, 999999999], support: { servantIds: [406000], craftEssenceIds: [9400010], future: true },
      quest: { id: 93050101, phase: 3, enemyHash: 'recorded', future: [false] },
      future: { opaque: [42, null] },
    },
  }));
  const edited = editChaldeaConfig(original, draft => { draft.quest!.phase = 2; });
  const library = updateEntry({ version: 1, entries: [{ id: 'copy', data: original }] }, 'copy', edited);
  const restored = decodeLibrary(JSON.stringify(library)).entries[0].data;
  assert.deepEqual(importFga(exportFga(restored)), edited);
  const state = readChaldeaConfig(restored);
  assert.equal(state.kind, 'ready');
  if (state.kind !== 'ready') throw Error('unreachable');
  assert.deepEqual(state.value.itemIds, [6503, 999999999]);
  assert.deepEqual(state.value.future, { opaque: [42, null] });
  assert.equal(state.value.support!.future, true);
  assert.deepEqual(state.value.quest!.future, [false]);
  assert.deepEqual(restored.battle_config_mat, ['Bone']);
  const pi = withBattleChoices(createFgaInterface(), library);
  const snapshot = JSON.parse(fgaTaskOverride({
    id: 'run', taskName: 'FGAA.Battle', enabled: true, expanded: true,
    optionValues: { [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'copy' } },
  }, pi));
  assert.deepEqual(snapshot[0].FGAA_Battle.custom_action_param.battleConfig, restored);
  const before = readChaldeaConfig(original);
  assert.equal(before.kind === 'ready' && before.value.quest!.phase, 3);
});

test('future or malformed extensions remain exportable but cannot be silently edited', () => {
  for (const extension of [
    { version: 2, region: 'future', itemIds: [99999999] },
    { version: 1, region: 'cn', quest: { id: 93050101 } },
    { version: 1, region: 'cn', itemIds: ['6503'] },
    { version: 1, region: 'cn', quest: { id: 93050101, phase: -1 } },
    null,
  ]) {
    const source = importFga(JSON.stringify({ fgaa_chaldea: extension, autoskill_cmd: 'a1' }));
    assert.deepEqual(importFga(exportFga(source)).fgaa_chaldea, extension);
    assert.throws(() => editChaldeaConfig(source, draft => { draft.region = 'jp'; }));
    assert.deepEqual(source.fgaa_chaldea, extension);
  }
});

test('optional region and quest phase stay unfinished; invalid edits are atomic', () => {
  const original = { autoskill_name: 'old' };
  assert.equal(readChaldeaConfig(original).kind, 'absent');
  const next = editChaldeaConfig(original, draft => { draft.quest = { id: 93050101, phase: null }; });
  assert.deepEqual(next.fgaa_chaldea, { version: 1, region: null, quest: { id: 93050101, phase: null } });
  assert.deepEqual(original, { autoskill_name: 'old' });
  assert.throws(() => editChaldeaConfig(next, draft => { draft.itemIds = [NaN]; }));
  assert.equal(readChaldeaConfig(next).kind, 'ready');
  assert.equal(chaldeaRegionForFga('En BFGO'), 'na');
  assert.equal(chaldeaRegionForFga('Jp BFGO'), 'jp');
  assert.equal(chaldeaRegionForFga('unknown'), null);
});
