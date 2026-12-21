import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGameRegion,
  resolveActiveProfileScope,
  resolveGameRegionFromInstance,
  type InstanceLikeForScope,
} from '../../src/fgaa/ai/profileScopeResolver';

test('normalizeGameRegion maps all 7 FGA server values accurately (including BFGO & case variants)', () => {
  assert.equal(normalizeGameRegion('Cn'), 'CN');
  assert.equal(normalizeGameRegion('Jp'), 'JP');
  assert.equal(normalizeGameRegion('Jp BFGO'), 'JP');
  assert.equal(normalizeGameRegion('En'), 'NA');
  assert.equal(normalizeGameRegion('En BFGO'), 'NA');
  assert.equal(normalizeGameRegion('Tw'), 'TW');
  assert.equal(normalizeGameRegion('Kr'), 'KR');

  // Case-insensitive and whitespace variations
  assert.equal(normalizeGameRegion('jp bfgo'), 'JP');
  assert.equal(normalizeGameRegion('EN  BFGO'), 'NA');
  assert.equal(normalizeGameRegion('cn'), 'CN');
  assert.equal(normalizeGameRegion('us'), 'NA');
  assert.equal(normalizeGameRegion(''), null);
  assert.equal(normalizeGameRegion(null), null);
});

test('resolveActiveProfileScope prefers outer resourceName over legacy task options and tab names', () => {
  const dualInstances: InstanceLikeForScope[] = [
    {
      id: 'inst_pc_cn',
      name: 'Instance A',
      resourceName: 'Cn',
      selectedTasks: [
        {
          enabled: true,
          optionValues: {
            'FGAA.Battle.server': { type: 'select', caseName: 'Jp' },
          },
        },
      ],
    },
    {
      id: 'inst_pc_jp',
      name: 'Instance B',
      resourceName: 'Jp BFGO',
      selectedTasks: [],
    },
    {
      id: 'inst_pc_na',
      name: 'Instance C',
      resourceName: 'En',
    },
  ];

  const cn = resolveActiveProfileScope({ instances: dualInstances, activeInstanceId: 'inst_pc_cn' });
  assert.equal(cn.detectedRegion, 'CN');
  assert.deepEqual(cn.scope, { profileId: 'inst_pc_cn', region: 'CN' });

  const jp = resolveActiveProfileScope({ instances: dualInstances, activeInstanceId: 'inst_pc_jp' });
  assert.equal(jp.detectedRegion, 'JP');
  assert.deepEqual(jp.scope, { profileId: 'inst_pc_jp', region: 'JP' });

  const na = resolveActiveProfileScope({ instances: dualInstances, activeInstanceId: 'inst_pc_na' });
  assert.equal(na.detectedRegion, 'NA');
  assert.deepEqual(na.scope, { profileId: 'inst_pc_na', region: 'NA' });
});

test('resolveActiveProfileScope detects CN + JP dual instances from real selectedTasks regardless of tab names', () => {
  const dualInstances: InstanceLikeForScope[] = [
    {
      id: 'inst_emu_1',
      name: 'Tab 1',
      resourceName: 'FGAA Default',
      selectedTasks: [
        {
          enabled: true,
          optionValues: {
            'FGAA.Battle.server': { type: 'select', caseName: 'Cn' },
          },
        },
      ],
    },
    {
      id: 'inst_emu_2',
      name: 'Tab 2',
      resourceName: 'FGAA Default',
      selectedTasks: [
        {
          enabled: true,
          optionValues: {
            'FGAA.Battle.server': { type: 'select', caseName: 'Jp' },
          },
        },
      ],
    },
    {
      id: 'inst_emu_3',
      name: '国服名字但实际配置日服',
      selectedTasks: [
        {
          enabled: false,
          optionValues: {
            'FGAA.StartGame.server': { type: 'select', caseName: 'Cn' },
          },
        },
        {
          enabled: true,
          optionValues: {
            'FGAA.Battle.server': { type: 'select', caseName: 'Jp BFGO' },
          },
        },
      ],
    },
  ];

  const cn = resolveActiveProfileScope({
    instances: dualInstances,
    activeInstanceId: 'inst_emu_1',
  });
  assert.equal(cn.detectedRegion, 'CN');
  assert.deepEqual(cn.scope, { profileId: 'inst_emu_1', region: 'CN' });

  const jp = resolveActiveProfileScope({
    instances: dualInstances,
    activeInstanceId: 'inst_emu_2',
  });
  assert.equal(jp.detectedRegion, 'JP');
  assert.deepEqual(jp.scope, { profileId: 'inst_emu_2', region: 'JP' });

  // Enabled task overrides disabled task AND overrides misleading tab name
  const jpOverridesTabName = resolveActiveProfileScope({
    instances: dualInstances,
    activeInstanceId: 'inst_emu_3',
  });
  assert.equal(jpOverridesTabName.detectedRegion, 'JP');
  assert.deepEqual(jpOverridesTabName.scope, { profileId: 'inst_emu_3', region: 'JP' });
});

test('resolveGameRegionFromInstance supports all server option key patterns and legacy tasks fallback', () => {
  const cases: Array<[string, string, 'CN' | 'JP' | 'NA' | 'TW' | 'KR']> = [
    ['server', 'Tw', 'TW'],
    ['FGAA.StartGame.server', 'Kr', 'KR'],
    ['FGAA.Lottery.server', 'En BFGO', 'NA'],
    ['fgaa_battle_server', 'Jp', 'JP'],
    ['fgaa:server', 'En', 'NA'],
  ];

  for (const [key, caseName, expected] of cases) {
    const fromSelected = resolveGameRegionFromInstance({
      id: `sel_${key}`,
      name: 'Neutral',
      selectedTasks: [{ enabled: true, optionValues: { [key]: { type: 'select', caseName } } }],
    });
    assert.equal(fromSelected, expected, `selectedTasks key=${key} case=${caseName}`);

    const fromLegacy = resolveGameRegionFromInstance({
      id: `leg_${key}`,
      name: 'Neutral',
      tasks: [{ enabled: true, optionValues: { [key]: { type: 'select', caseName } } }],
    });
    assert.equal(fromLegacy, expected, `legacy tasks key=${key} case=${caseName}`);
  }

  // Falls back to disabled task when no enabled task has server option
  assert.equal(
    resolveGameRegionFromInstance({
      id: 'disabled_only',
      name: 'Neutral',
      selectedTasks: [
        { enabled: true, optionValues: { 'FGAA.Battle.times': { type: 'input', value: '5' } } },
        { enabled: false, optionValues: { 'FGAA.Battle.server': { type: 'select', caseName: 'Jp' } } },
      ],
    }),
    'JP',
  );

  // Manual override preserves detectedRegion
  const overridden = resolveActiveProfileScope({
    instances: [
      {
        id: 'inst_jp',
        name: 'My Emulator',
        selectedTasks: [
          { enabled: true, optionValues: { 'FGAA.Battle.server': { type: 'select', caseName: 'Jp' } } },
        ],
      },
    ],
    activeInstanceId: 'inst_jp',
    overrideRegion: 'NA',
  });
  assert.equal(overridden.detectedRegion, 'JP');
  assert.equal(overridden.scope.region, 'NA');
});
