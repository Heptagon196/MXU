import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  globalDefaults,
  loadGlobals,
  loadGlobalsDocument,
  normalizeGlobalSettingServer,
  resolveGlobalsForServer,
  saveGlobals,
  saveGlobalsDocument,
  settingsKey,
  validateGlobals,
  validateServerOverrides,
} from '../src/fgaa/globalSettings.ts';
import { createFgaInterface, fgaTaskOverride } from '../src/fgaa/taskInterface.ts';
test('global storage rejects corrupt data without overwriting and backs up previous values', () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
  assert.deepEqual(loadGlobals(storage), globalDefaults);
  saveGlobals(storage, { ...globalDefaults, skill_delay: 750 });
  const before = storage.getItem(settingsKey);
  saveGlobals(storage, { ...globalDefaults, skill_delay: 900 });
  assert.equal(storage.getItem(`${settingsKey}.bak`), before);
  assert.equal(loadGlobals(storage).skill_delay, 900);
  storage.setItem(settingsKey, '{broken');
  assert.throws(() => saveGlobals(storage, globalDefaults));
  assert.equal(storage.getItem(settingsKey), '{broken');
  for (const change of [
    { skill_delay: '20' },
    { min_similarity: 101 },
    { selected_boost_item: -2 },
    { wait_multiplier: 1.5 },
    { unknown: true },
  ])
    assert.throws(() => validateGlobals({ ...globalDefaults, ...change }));
});
test('task snapshots freeze supplied globals and later tasks receive changed values', () => {
  const task = {
    id: 'task-1',
    taskName: 'FGAA.FP',
    enabled: true,
    expanded: true,
    optionValues: {},
  };
  const globals = { ...globalDefaults, skill_delay: 750 };
  const first = fgaTaskOverride(task, createFgaInterface(), globals);
  globals.skill_delay = 900;
  const second = fgaTaskOverride(task, createFgaInterface(), globals);
  assert.equal(JSON.parse(first)[0].FGAA_FP.custom_action_param.globals.skill_delay, 750);
  assert.equal(JSON.parse(second)[0].FGAA_FP.custom_action_param.globals.skill_delay, 900);
});

test('per-server global overrides persist alongside shared defaults and resolve by task server', () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
  assert.equal(normalizeGlobalSettingServer('Jp BFGO'), 'Jp');
  assert.equal(normalizeGlobalSettingServer('En BFGO'), 'En');
  assert.equal(normalizeGlobalSettingServer('NA'), 'En');
  assert.equal(normalizeGlobalSettingServer('invalid'), null);

  const overrides = validateServerOverrides({
    Jp: { skill_delay: 900, min_similarity: 85 },
    En: {},
  });
  assert.deepEqual(overrides, { Jp: { skill_delay: 900, min_similarity: 85 } });
  assert.throws(() => validateServerOverrides({ Unknown: { skill_delay: 100 } }));
  assert.throws(() => validateServerOverrides({ Jp: { min_similarity: 200 } }));

  saveGlobalsDocument(storage, { ...globalDefaults, skill_delay: 500 }, overrides);
  const loaded = loadGlobalsDocument(storage);
  assert.equal(loaded.values.skill_delay, 500);
  assert.deepEqual(loaded.serverOverrides, { Jp: { skill_delay: 900, min_similarity: 85 } });

  assert.equal(resolveGlobalsForServer(loaded.values, 'Cn', loaded.serverOverrides).skill_delay, 500);
  assert.equal(resolveGlobalsForServer(loaded.values, 'Jp', loaded.serverOverrides).skill_delay, 900);
  assert.equal(resolveGlobalsForServer(loaded.values, 'Jp BFGO', loaded.serverOverrides).min_similarity, 85);

  const task = {
    id: 'task-server-override',
    taskName: 'FGAA.FP',
    enabled: true,
    expanded: true,
    optionValues: {},
  };
  const pi = createFgaInterface();
  const cnPayload = JSON.parse(
    fgaTaskOverride(task, pi, loaded.values, undefined, loaded.serverOverrides, 'Cn'),
  )[0].FGAA_FP.custom_action_param;
  const jpPayload = JSON.parse(
    fgaTaskOverride(task, pi, loaded.values, undefined, loaded.serverOverrides, 'Jp BFGO'),
  )[0].FGAA_FP.custom_action_param;
  assert.equal(cnPayload.server, 'Cn');
  assert.equal(cnPayload.globals.skill_delay, 500);
  assert.equal(jpPayload.server, 'Jp BFGO');
  assert.equal(jpPayload.globals.skill_delay, 900);
  assert.equal(jpPayload.globals.min_similarity, 85);
});

test('inventory full action globals validate allowed modes and support per-server overrides', () => {
  assert.equal(globalDefaults.inventory_full_servant_action, 'stop');
  assert.equal(globalDefaults.inventory_full_ce_action, 'stop');
  assert.equal(globalDefaults.inventory_full_archive_bond_ce, true);

  const valid = validateGlobals({
    ...globalDefaults,
    inventory_full_servant_action: 'archive_then_burn',
    inventory_full_ce_action: 'burn',
    inventory_full_archive_bond_ce: true,
  });
  assert.equal(valid.inventory_full_servant_action, 'archive_then_burn');
  assert.equal(valid.inventory_full_ce_action, 'burn');
  assert.equal(valid.inventory_full_archive_bond_ce, true);

  assert.throws(() =>
    validateGlobals({ ...globalDefaults, inventory_full_servant_action: 'delete_all' }),
  );
  assert.throws(() =>
    validateGlobals({ ...globalDefaults, inventory_full_ce_action: 'burn_5star' }),
  );
  assert.throws(() =>
    validateServerOverrides({ Cn: { inventory_full_ce_action: 'invalid_mode' } }),
  );

  const overrides = validateServerOverrides({
    Cn: {
      inventory_full_servant_action: 'archive',
      inventory_full_ce_action: 'archive_then_burn',
      inventory_full_archive_bond_ce: true,
    },
  });
  const resolvedCn = resolveGlobalsForServer(globalDefaults, 'Cn', overrides);
  assert.equal(resolvedCn.inventory_full_servant_action, 'archive');
  assert.equal(resolvedCn.inventory_full_ce_action, 'archive_then_burn');
  assert.equal(resolvedCn.inventory_full_archive_bond_ce, true);
});
