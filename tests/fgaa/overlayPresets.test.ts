import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectOverlayPresets,
  collectOverlayPresetsWithReport,
  MAX_OVERLAY_PRESETS,
} from '../../src/fgaa/overlayPresets.ts';
import {
  createFgaInterface,
  fgaTaskOverride,
  taskOptionKey,
  withBattleChoices,
} from '../../src/fgaa/taskInterface.ts';
import { globalDefaults } from '../../src/fgaa/globalSettings.ts';
import type { BattleLibrary } from '../../src/fgaa/battleLibrary.ts';
import { chaldeaConfigKey } from '../../src/fgaa/chaldeaConfig.ts';
import { buildMedusaSaberConditionalPlan } from '../../src/fgaa/medusaFixture.ts';
import { emptyPartyEditorConfig, partyEditorConfigKey } from '../../src/fgaa/partyEditorConfig.ts';
import type { Instance, SelectedTask } from '../../src/types/interface.ts';

const fallbackTranslate = (
  _key: string,
  fallback: string,
  params?: Record<string, string | number>,
) =>
  params
    ? fallback.replace(/\{\{(\w+)\}\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      )
    : fallback;

test('Battle preset enriches label, subtitle, mode, server, and badges (conditional turns, card-pick, quest, refill, limits)', () => {
  const pe = emptyPartyEditorConfig();
  pe.conditionalBattle = buildMedusaSaberConditionalPlan();

  const library: BattleLibrary = {
    version: 1,
    entries: [
      {
        id: 'cfg-morgan',
        data: {
          autoskill_name: '90++ 摩根 3T',
          autoskill_cmd: 'a1,b1,4',
          autoskill_party: '2',
          battle_config_server: 'Cn',
          [chaldeaConfigKey]: {
            version: 1,
            region: 'cn',
            quest: { id: 94001234, phase: 2 },
          },
          [partyEditorConfigKey]: pe,
        },
      },
    ],
  };

  const project = withBattleChoices(createFgaInterface(), library);
  const battleTask: SelectedTask = {
    id: 'battle-1',
    taskName: 'FGAA.Battle',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'cfg-morgan' },
      [taskOptionKey('Battle', 'navigate_quest')]: { type: 'switch', value: true },
      [taskOptionKey('Battle', 'refill_resource')]: { type: 'select', caseName: 'Gold' },
      [taskOptionKey('Battle', 'refill_count')]: { type: 'input', values: { value: '5' } },
      [taskOptionKey('Battle', 'should_limit_runs')]: { type: 'switch', value: true },
      [taskOptionKey('Battle', 'limit_runs')]: { type: 'input', values: { value: '10' } },
    },
  };
  const customNamedBattle: SelectedTask = {
    ...battleTask,
    id: 'battle-2',
    customName: '无限池主力队',
  };

  const instances: Instance[] = [
    {
      id: 'default',
      name: 'Default',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: [battleTask, customNamedBattle],
    },
  ];

  const presets = collectOverlayPresets(
    instances,
    'default',
    project,
    (task, pi) => fgaTaskOverride(task, pi, globalDefaults, library, undefined, 'Cn'),
    fallbackTranslate,
    {
      library,
      activeServer: 'Cn',
      resolveQuestName: (_region, id) => (id === 94001234 ? '奥尔良 90++' : null),
    },
  );

  assert.equal(presets.length, 2);

  // Without customName, label uses selected battle config name instead of generic "Default · Battle".
  const first = presets[0];
  assert.equal(first.label, 'Default · 90++ 摩根 3T');
  assert.equal(first.mode, 'Battle');
  assert.equal(first.server, 'Cn');
  assert.ok(first.subtitle?.includes('奥尔良 90++ · P2'));
  assert.ok(first.subtitle?.includes('Gold ×5'));
  assert.ok(first.subtitle?.includes('10 runs'));
  assert.ok(first.badges?.some((b) => /Cond\. \d+T/.test(b)));
  assert.ok(first.badges?.includes('Card pick'));
  assert.ok(first.badges?.includes('Locate quest'));
  assert.ok((first.badges?.length ?? 0) <= 5);

  // With customName, label keeps customName and subtitle includes the battle config name.
  const second = presets[1];
  assert.equal(second.label, 'Default · 无限池主力队');
  assert.ok(second.subtitle?.startsWith('90++ 摩根 3T'));
});

test('non-Battle presets emit concise subtitle, mode, server, and badges', () => {
  const project = createFgaInterface();
  const fpTask: SelectedTask = {
    id: 'fp-1',
    taskName: 'FGAA.FP',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('FP', 'should_fp_limit')]: { type: 'switch', value: true },
      [taskOptionKey('FP', 'fp_limit')]: { type: 'input', values: { value: '25' } },
    },
  };
  const ceBombTask: SelectedTask = {
    id: 'ce-1',
    taskName: 'FGAA.CEBomb',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('CEBomb', 'ce_bomb_target_rarity')]: { type: 'input', values: { value: '2' } },
    },
  };
  const startGameTask: SelectedTask = {
    id: 'sg-1',
    taskName: 'FGAA.StartGame',
    enabled: true,
    expanded: false,
    optionValues: {},
  };
  const navTask: SelectedTask = {
    id: 'nav-1',
    taskName: 'FGAA.Navigate',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('Navigate', 'quest_config')]: {
        type: 'input',
        values: {
          value: JSON.stringify({ version: 1, region: 'jp', quest: { id: 94009999, phase: 1 } }),
        },
      },
    },
  };

  const instances: Instance[] = [
    {
      id: 'home',
      name: 'JP',
      resourceName: 'Jp',
      isRunning: false,
      selectedTasks: [fpTask, ceBombTask, startGameTask, navTask],
    },
  ];

  const presets = collectOverlayPresets(
    instances,
    'home',
    project,
    (task, pi) => fgaTaskOverride(task, pi, globalDefaults, undefined, undefined, 'Jp'),
    fallbackTranslate,
    { activeServer: 'Jp' },
  );

  assert.equal(presets.length, 4);

  const fp = presets.find((p) => p.mode === 'FP')!;
  assert.equal(fp.server, 'Jp');
  assert.equal(fp.subtitle, '25 rolls');
  assert.deepEqual(fp.badges, ['25 rolls']);

  const ce = presets.find((p) => p.mode === 'CEBomb')!;
  assert.equal(ce.subtitle, '2★ CEs');
  assert.deepEqual(ce.badges, ['2★ CEs']);

  const sg = presets.find((p) => p.mode === 'StartGame')!;
  assert.equal(sg.server, 'Jp');
  assert.equal(sg.subtitle, 'com.aniplex.fategrandorder');

  const nav = presets.find((p) => p.mode === 'Navigate')!;
  assert.equal(nav.server, 'Jp');
  assert.equal(nav.subtitle, 'Quest #94009999 · P1');
  assert.deepEqual(nav.badges, ['Locate quest']);
});

test('caps saved presets at Rust 200 limit and skips oversized individual presets with warning counters', () => {
  const project = createFgaInterface();
  const tasks: SelectedTask[] = Array.from({ length: 205 }, (_, i) => ({
    id: `fp-${i}`,
    taskName: 'FGAA.FP',
    enabled: true,
    expanded: false,
    optionValues: {},
  }));
  const instances: Instance[] = [
    {
      id: 'home',
      name: 'Default',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: tasks,
    },
  ];

  const countReport = collectOverlayPresetsWithReport(
    instances,
    'home',
    project,
    (task, pi) => fgaTaskOverride(task, pi, globalDefaults, undefined, undefined, 'Cn'),
    fallbackTranslate,
    { activeServer: 'Cn' },
  );
  assert.equal(countReport.presets.length, MAX_OVERLAY_PRESETS);
  assert.equal(countReport.publishedCount, 200);
  assert.equal(countReport.skippedCountLimitCount, 5);
  assert.ok(countReport.warnings.length > 0);

  // Oversized single preset is skipped individually without failing subsequent valid presets.
  const mixedInstances: Instance[] = [
    {
      id: 'home',
      name: 'Default',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: [
        { id: 'huge', taskName: 'FGAA.FP', enabled: true, expanded: false, optionValues: {} },
        { id: 'small', taskName: 'FGAA.FP', enabled: true, expanded: false, optionValues: {} },
      ],
    },
  ];

  const sizeReport = collectOverlayPresetsWithReport(
    mixedInstances,
    'home',
    project,
    (task) =>
      task.id === 'huge'
        ? JSON.stringify([{ FGAA_FP: { pad: 'x'.repeat(20_000) } }])
        : JSON.stringify([{ FGAA_FP: { custom_action_param: { mode: 'FP', server: 'Cn' } } }]),
    fallbackTranslate,
    {
      activeServer: 'Cn',
      maxSinglePipelineBytes: 4_096,
      maxTotalPipelineBytes: 64 * 1024,
    },
  );
  assert.equal(sizeReport.skippedOversizedCount, 1);
  assert.equal(sizeReport.publishedCount, 1);
  assert.equal(sizeReport.presets[0].id, 'home/small');
  assert.ok(sizeReport.warnings.some((w) => w.includes('home/huge')));
});

test('collectOverlayPresetsWithReport enforces UTF-8 byte bounds on CJK labels/subtitles and forwards source.resourceName (Issue #7)', () => {
  const project = createFgaInterface();
  const longCjk = '刷'.repeat(500); // 500 JS chars = 1500 UTF-8 bytes > 1000 Rust byte cap
  const receivedResources: Array<string | undefined> = [];
  const instances: Instance[] = [
    {
      id: 'home',
      name: longCjk,
      resourceName: 'Jp',
      isRunning: false,
      selectedTasks: [
        {
          id: 't1',
          taskName: 'FGAA.FP',
          customName: longCjk,
          enabled: true,
          expanded: false,
          optionValues: {},
        },
      ],
    },
  ];

  const report = collectOverlayPresetsWithReport(
    instances,
    'home',
    project,
    (task, pi, resourceName) => {
      receivedResources.push(resourceName);
      return fgaTaskOverride(task, pi, globalDefaults, undefined, undefined, resourceName ?? 'Cn');
    },
    fallbackTranslate,
    { activeServer: 'Cn' },
  );

  assert.deepEqual(receivedResources, ['Jp']);
  assert.equal(report.publishedCount, 1);
  const labelBytes = new TextEncoder().encode(report.presets[0].label).length;
  assert.ok(labelBytes <= 1000, `expected UTF-8 label bytes <= 1000, got ${labelBytes}`);
  assert.equal(report.presets[0].server, 'Jp');
});
