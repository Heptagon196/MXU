import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFgaInterface,
  fgaTaskOverride,
  normalizeEffectiveRefillResource,
  resolveRefillCountChange,
  resolveRefillResourceSelection,
  resolveServantAscensionMode,
  servantAscensionBooleans,
  servantAscensionModes,
  taskOptionKey,
  withBattleChoices,
} from '../../src/fgaa/taskInterface.ts';
import { updateRefillMemory } from '../../src/fgaa/refillMemory.ts';
import { collectOverlayLaunchers } from '../../src/fgaa/overlayLaunchers.ts';
import { globalDefaults } from '../../src/fgaa/globalSettings.ts';
import {
  coreUiEnUS,
  coreUiJaJP,
  coreUiKoKR,
  coreUiZhCN,
  coreUiZhTW,
} from '../../src/fgaa/coreUiI18n.ts';
import type { SelectedTask } from '../../src/types/interface.ts';

const refillResourceKey = taskOptionKey('Battle', 'refill_resource');
const refillCountKey = taskOptionKey('Battle', 'refill_count');

function applyBattleLauncherResourceClick(task: SelectedTask, clickedItem: string): SelectedTask {
  const rawResource =
    task.optionValues[refillResourceKey]?.type === 'select'
      ? task.optionValues[refillResourceKey].caseName
      : 'none';
  const rawCount =
    task.optionValues[refillCountKey]?.type === 'input'
      ? task.optionValues[refillCountKey].values.value
      : '0';
  const effectiveResource = normalizeEffectiveRefillResource(rawResource, rawCount);
  const target = effectiveResource === clickedItem ? 'none' : clickedItem;
  const next = resolveRefillResourceSelection(
    effectiveResource,
    target,
    rawCount,
    task.fgaaRefillCounts,
  );
  let updated = updateRefillMemory(task, refillResourceKey, {
    type: 'select',
    caseName: next.refill_resource,
  });
  updated = updateRefillMemory(updated, refillCountKey, {
    type: 'input',
    values: { value: next.refill_count },
  });
  return updated;
}

function applyBattleLauncherCountEdit(task: SelectedTask, nextRaw: string): SelectedTask {
  const rawResource =
    task.optionValues[refillResourceKey]?.type === 'select'
      ? task.optionValues[refillResourceKey].caseName
      : 'none';
  const rawCount =
    task.optionValues[refillCountKey]?.type === 'input'
      ? task.optionValues[refillCountKey].values.value
      : '0';
  const effectiveResource = normalizeEffectiveRefillResource(rawResource, rawCount);
  const next = resolveRefillCountChange(effectiveResource, nextRaw);
  let updated = updateRefillMemory(task, refillCountKey, {
    type: 'input',
    values: { value: next.refill_count },
  });
  if (next.resourceChanged) {
    updated = updateRefillMemory(updated, refillResourceKey, {
      type: 'select',
      caseName: next.refill_resource,
    });
  }
  return updated;
}

test('O-P0-3: BattleLauncher refill selection bumps 0->1, resets on 0, and stays consistent with refillMemory', () => {
  let task: SelectedTask = {
    id: 'battle-task-1',
    taskName: 'FGAA.Battle',
    enabled: true,
    expanded: true,
    optionValues: {},
  };

  // Selecting Gold from default (none, 0) automatically bumps count to 1
  task = applyBattleLauncherResourceClick(task, 'Gold');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'Gold' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '1' } });

  // Increasing Gold to 5
  task = applyBattleLauncherCountEdit(task, '5');
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '5' } });
  assert.equal(task.fgaaRefillCounts?.Gold, '5');

  // Switching directly to unused Silver starts Silver at 1 (never 0) while preserving Gold=5
  task = applyBattleLauncherResourceClick(task, 'Silver');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'Silver' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '1' } });
  assert.equal(task.fgaaRefillCounts?.Gold, '5');

  // Switching back to Gold restores its remembered positive count (5)
  task = applyBattleLauncherResourceClick(task, 'Gold');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'Gold' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '5' } });

  // Toggling Gold off sets resource='none' and count='0' cleanly while keeping Gold=5 in memory
  task = applyBattleLauncherResourceClick(task, 'Gold');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'none' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '0' } });
  assert.equal(task.fgaaRefillCounts?.Gold, '5');

  // Selecting SQ from none starts at 1; decrementing to 0 auto-cancels SQ back to 'none'
  task = applyBattleLauncherResourceClick(task, 'SQ');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'SQ' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '1' } });

  task = applyBattleLauncherCountEdit(task, '0');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'none' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '0' } });
  assert.equal(task.fgaaRefillCounts?.SQ, '0');

  // Re-selecting SQ after it was decremented to 0 bumps it back to 1 (no 0-trap!)
  task = applyBattleLauncherResourceClick(task, 'SQ');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'SQ' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '1' } });

  // Intermediate empty string during manual typing keeps SQ selected until a valid digit is entered
  task = applyBattleLauncherCountEdit(task, '');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'SQ' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '' } });

  task = applyBattleLauncherCountEdit(task, '3');
  assert.deepEqual(task.optionValues[refillResourceKey], { type: 'select', caseName: 'SQ' });
  assert.deepEqual(task.optionValues[refillCountKey], { type: 'input', values: { value: '3' } });

  // Snapshot protocol stays 100% compatible with engine
  const pi = withBattleChoices(createFgaInterface(), {
    version: 1,
    entries: [{ id: 'cfg-1', data: { autoskill_name: 'Team', autoskill_cmd: 'a1' } }],
  });
  task.optionValues[taskOptionKey('Battle', 'battle_config')] = {
    type: 'select',
    caseName: 'cfg-1',
  };
  const snapshot = JSON.parse(fgaTaskOverride(task, pi))[0].FGAA_Battle.custom_action_param;
  assert.equal(snapshot.launcher.refill_resource, 'SQ');
  assert.equal(snapshot.launcher.refill_count, 3);
});

test('O-P0-3: legacy (Gold, 0) state normalizes to none and never highlights an apple at 0', () => {
  assert.equal(normalizeEffectiveRefillResource('Gold', '0'), 'none');
  assert.equal(normalizeEffectiveRefillResource('SQ', '00'), 'none');
  assert.equal(normalizeEffectiveRefillResource('Gold', '1'), 'Gold');
  assert.equal(normalizeEffectiveRefillResource('Gold', ''), 'Gold');
  assert.equal(normalizeEffectiveRefillResource('none', '5'), 'none');
});

test('O-P1-1: ServantLevel 3-way ascension mode maps cleanly onto the 2 engine booleans', () => {
  assert.deepEqual(servantAscensionModes, ['none', 'redirect', 'perform']);
  assert.equal(resolveServantAscensionMode(false, false), 'none');
  assert.equal(resolveServantAscensionMode(true, false), 'redirect');
  assert.equal(resolveServantAscensionMode(true, true), 'perform');
  // Legacy invalid (false, true) matches AutoServantLevel.kt:186-200 behavior -> 'none'
  assert.equal(resolveServantAscensionMode(false, true), 'none');

  assert.deepEqual(servantAscensionBooleans('none'), {
    level_redirect_servant_ascension: false,
    level_perform_servant_ascension: false,
  });
  assert.deepEqual(servantAscensionBooleans('redirect'), {
    level_redirect_servant_ascension: true,
    level_perform_servant_ascension: false,
  });
  assert.deepEqual(servantAscensionBooleans('perform'), {
    level_redirect_servant_ascension: true,
    level_perform_servant_ascension: true,
  });

  // Verify wire protocol emitted by fgaTaskOverride keeps both boolean keys + grail intact
  const pi = createFgaInterface();
  for (const mode of servantAscensionModes) {
    const booleans = servantAscensionBooleans(mode);
    const task: SelectedTask = {
      id: `servant-${mode}`,
      taskName: 'FGAA.ServantLevel',
      enabled: true,
      expanded: true,
      optionValues: {
        [taskOptionKey('ServantLevel', 'level_redirect_servant_ascension')]: {
          type: 'switch',
          value: booleans.level_redirect_servant_ascension,
        },
        [taskOptionKey('ServantLevel', 'level_perform_servant_ascension')]: {
          type: 'switch',
          value: booleans.level_perform_servant_ascension,
        },
        [taskOptionKey('ServantLevel', 'level_redirect_servant_grail')]: {
          type: 'switch',
          value: true,
        },
      },
    };
    const launcher = JSON.parse(fgaTaskOverride(task, pi))[0].FGAA_ServantLevel.custom_action_param
      .launcher;
    assert.equal(
      launcher.level_redirect_servant_ascension,
      booleans.level_redirect_servant_ascension,
    );
    assert.equal(
      launcher.level_perform_servant_ascension,
      booleans.level_perform_servant_ascension,
    );
    assert.equal(launcher.level_redirect_servant_grail, true);
  }
});

test('O-P1-1: overlayLaunchers preserves 3 ServantLevel boolean fields and provides 5-locale ascensionUi', () => {
  const bundles = [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const;

  const pi = createFgaInterface();
  const emptyLib = { version: 1 as const, entries: [] };

  for (const [locale, bundle] of bundles) {
    assert.ok(bundle.servantAscension.label.trim().length > 0, `${locale} missing label`);
    for (const mode of servantAscensionModes) {
      assert.ok(bundle.servantAscension.modes[mode].trim().length > 0, `${locale} missing ${mode}`);
      assert.ok(bundle.servantAscension.hints[mode].trim().length > 0, `${locale} missing hint ${mode}`);
    }

    const translate = (key: string, fallback?: string) => {
      if (key === 'servantAscension.label') return bundle.servantAscension.label;
      if (key === 'servantAscension.modes.none') return bundle.servantAscension.modes.none;
      if (key === 'servantAscension.modes.redirect') return bundle.servantAscension.modes.redirect;
      if (key === 'servantAscension.modes.perform') return bundle.servantAscension.modes.perform;
      return fallback ?? key;
    };

    const templates = collectOverlayLaunchers(pi, emptyLib, globalDefaults, translate);
    const servant = templates.find((t) => t.mode === 'ServantLevel' && t.server === 'Cn');
    assert.ok(servant, `${locale}: missing Cn ServantLevel template`);
    assert.equal(servant.fields.length, 3);
    assert.deepEqual(
      servant.fields.map((f) => [f.key, f.kind, f.value]),
      [
        ['level_redirect_servant_ascension', 'boolean', false],
        ['level_perform_servant_ascension', 'boolean', false],
        ['level_redirect_servant_grail', 'boolean', false],
      ],
    );
    const redirectField = servant.fields[0];
    assert.equal(redirectField.ascensionUi?.label, bundle.servantAscension.label);
    assert.equal(redirectField.ascensionUi?.noneLabel, bundle.servantAscension.modes.none);
    assert.equal(redirectField.ascensionUi?.redirectLabel, bundle.servantAscension.modes.redirect);
    assert.equal(redirectField.ascensionUi?.performLabel, bundle.servantAscension.modes.perform);
  }
});
