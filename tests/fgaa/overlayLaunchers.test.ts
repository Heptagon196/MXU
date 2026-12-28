import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectOverlayLaunchers,
  collectOverlayLaunchersWithReport,
  DEFAULT_MAX_OVERLAY_LAUNCHERS,
} from '../../src/fgaa/overlayLaunchers.ts';
import { createFgaInterface, taskServers } from '../../src/fgaa/taskInterface.ts';
import { globalDefaults } from '../../src/fgaa/globalSettings.ts';
import type { BattleLibrary } from '../../src/fgaa/battleLibrary.ts';
import { chaldeaConfigKey } from '../../src/fgaa/chaldeaConfig.ts';
import { buildMedusaSaberConditionalPlan } from '../../src/fgaa/medusaFixture.ts';
import { emptyPartyEditorConfig, partyEditorConfigKey } from '../../src/fgaa/partyEditorConfig.ts';

const translate = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => {
  const base =
    key === 'tasks.modes.Battle'
      ? 'Battle'
      : key === 'tasks.modes.FP'
        ? 'FP summon'
        : fallback ?? key;
  if (!params) return base;
  return base.replace(/\{\{(\w+)\}\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
};

test('avoids 7-server cartesian explosion by capping templates and prioritizing active and installed servers', () => {
  // 300 Any-server configs would naively explode to 300 * 7 + 42 = 2142 templates (> 1000 Rust limit).
  const entries = Array.from({ length: 300 }, (_, i) => ({
    id: `any-${i}`,
    data: { autoskill_name: `Universal Config ${i}`, autoskill_cmd: 'a1' },
  }));
  const library: BattleLibrary = { version: 1, entries };
  const project = createFgaInterface();

  const templates = collectOverlayLaunchers(
    project,
    library,
    globalDefaults,
    translate,
    undefined,
    {
      activeServer: 'Cn',
      preferredServers: ['Jp'],
    },
  );

  assert.ok(templates.length <= DEFAULT_MAX_OVERLAY_LAUNCHERS);
  assert.equal(templates.length, DEFAULT_MAX_OVERLAY_LAUNCHERS);

  // Every server retains all 6 non-Battle modes (42 total).
  const nonBattle = templates.filter((t) => t.mode !== 'Battle');
  assert.equal(nonBattle.length, taskServers.length * 6);
  for (const server of taskServers) {
    assert.equal(nonBattle.filter((t) => t.server === server).length, 6);
  }

  // Active server ('Cn') and preferred installed server ('Jp') both keep 100% of the 300 configs.
  assert.equal(templates.filter((t) => t.mode === 'Battle' && t.server === 'Cn').length, 300);
  assert.equal(templates.filter((t) => t.mode === 'Battle' && t.server === 'Jp').length, 300);

  // All template IDs remain strictly unique.
  assert.equal(new Set(templates.map((t) => t.id)).size, templates.length);
});

test('explicit-server configs on non-active servers are prioritized ahead of Any-server overflow', () => {
  const entries = [
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `any-${i}`,
      data: { autoskill_name: `Any ${i}`, autoskill_cmd: 'a1' },
    })),
    {
      id: 'kr-only',
      data: { autoskill_name: 'KR Dedicated', battle_config_server: 'Kr', autoskill_cmd: 'b1' },
    },
  ];
  const library: BattleLibrary = { version: 1, entries };

  // Tight cap: 42 non-Battle + 20 Cn Any + 1 Kr explicit = 63; set maxTemplates = 63.
  const templates = collectOverlayLaunchers(
    createFgaInterface(),
    library,
    globalDefaults,
    translate,
    undefined,
    {
      activeServer: 'Cn',
      maxTemplates: 63,
    },
  );

  assert.equal(templates.length, 63);
  assert.ok(templates.some((t) => t.id === 'Kr/Battle/kr-only'));
  assert.equal(templates.filter((t) => t.mode === 'Battle' && t.server === 'Cn').length, 20);
});

test('enriches launcher templates with subtitle and badges (modeLabel, conditional turns, card-pick, party, raid, quest)', () => {
  const pe = emptyPartyEditorConfig();
  pe.conditionalBattle = buildMedusaSaberConditionalPlan();

  const library: BattleLibrary = {
    version: 1,
    entries: [
      {
        id: 'cond-entry',
        data: {
          autoskill_name: 'Medusa 90++',
          autoskill_notes: 'First wave arts loop\nSecond line ignored',
          autoskill_party: '4',
          add_raid_delay: true,
          battle_config_server: 'Jp',
          [chaldeaConfigKey]: {
            version: 1,
            region: 'jp',
            quest: { id: 94001111, phase: 1 },
          },
          [partyEditorConfigKey]: pe,
        },
      },
    ],
  };

  const before = JSON.stringify(library);
  const templates = collectOverlayLaunchers(
    createFgaInterface(),
    library,
    globalDefaults,
    translate,
  );

  const jpBattle = templates.find((t) => t.id === 'Jp/Battle/cond-entry')!;
  assert.ok(jpBattle);
  assert.equal(jpBattle.label, 'Medusa 90++');
  assert.equal(jpBattle.subtitle, 'First wave arts loop');
  assert.ok(jpBattle.badges?.includes('Battle'));
  assert.ok(jpBattle.badges?.some((b) => /Cond\. \d+T/.test(b)));
  assert.ok(jpBattle.badges?.includes('Card pick'));
  assert.ok(jpBattle.badges?.includes('Party 5'));
  assert.ok((jpBattle.badges?.length ?? 0) <= 5);

  const fp = templates.find((t) => t.id === 'Cn/FP/default')!;
  assert.equal(fp.label, 'FP summon');
  assert.equal(fp.subtitle, 'Auto-summon Friend Points');

  // Saved battle library is never mutated.
  assert.equal(JSON.stringify(library), before);
});

test('computes per-server SQ refill choices from resolved serverOverrides including Jp BFGO and En BFGO', () => {
  const library: BattleLibrary = {
    version: 1,
    entries: [
      { id: 'universal', data: { autoskill_name: 'Universal 3T', autoskill_cmd: 'a1' } },
    ],
  };
  const project = createFgaInterface();

  const refillChoicesOf = (
    templates: ReturnType<typeof collectOverlayLaunchers>,
    server: string,
  ): string[] => {
    const tmpl = templates.find((t) => t.id === `${server}/Battle/universal`);
    assert.ok(tmpl, `missing template for ${server}`);
    const field = tmpl.fields.find((f) => f.key === 'refill_resource');
    assert.ok(field?.choices, `missing refill_resource choices for ${server}`);
    // Verify pipeline globals agree with refill_resource choices!
    const pipeline = JSON.parse(tmpl.pipelineOverride);
    const hideSq = Boolean(pipeline[0].FGAA_Battle.custom_action_param.globals.hide_sq_in_ap_resources);
    const values = field.choices.map((c) => c.value);
    assert.equal(values.includes('SQ'), !hideSq, `${server} choices must match pipeline hide_sq`);
    return values;
  };

  // Case 1: Base allows SQ (hide_sq=false), Jp override hides SQ (hide_sq=true).
  const baseAllow = { ...globalDefaults, hide_sq_in_ap_resources: false };
  const jpHideTemplates = collectOverlayLaunchers(
    project,
    library,
    baseAllow,
    translate,
    { Jp: { hide_sq_in_ap_resources: true } },
    { activeServer: 'Jp BFGO' },
  );
  assert.equal(refillChoicesOf(jpHideTemplates, 'Jp').includes('SQ'), false);
  assert.equal(refillChoicesOf(jpHideTemplates, 'Jp BFGO').includes('SQ'), false);
  assert.equal(refillChoicesOf(jpHideTemplates, 'Cn').includes('SQ'), true);
  assert.equal(refillChoicesOf(jpHideTemplates, 'En').includes('SQ'), true);
  assert.equal(refillChoicesOf(jpHideTemplates, 'En BFGO').includes('SQ'), true);

  // Case 2 (opposite): Base hides SQ (hide_sq=true), En override allows SQ (hide_sq=false).
  const baseHide = { ...globalDefaults, hide_sq_in_ap_resources: true };
  const enAllowTemplates = collectOverlayLaunchers(
    project,
    library,
    baseHide,
    translate,
    { En: { hide_sq_in_ap_resources: false } },
    { activeServer: 'En BFGO' },
  );
  assert.equal(refillChoicesOf(enAllowTemplates, 'En').includes('SQ'), true);
  assert.equal(refillChoicesOf(enAllowTemplates, 'En BFGO').includes('SQ'), true);
  assert.equal(refillChoicesOf(enAllowTemplates, 'Cn').includes('SQ'), false);
  assert.equal(refillChoicesOf(enAllowTemplates, 'Jp').includes('SQ'), false);
  assert.equal(refillChoicesOf(enAllowTemplates, 'Jp BFGO').includes('SQ'), false);
});

test('skips individual oversized launcher entries with warning counters without failing remaining templates', () => {
  const library: BattleLibrary = {
    version: 1,
    entries: [
      {
        id: 'oversized-one',
        data: {
          autoskill_name: 'Huge Config',
          autoskill_notes: 'x'.repeat(20_000),
          autoskill_cmd: 'a1',
        },
      },
      {
        id: 'normal-one',
        data: { autoskill_name: 'Normal Config', autoskill_cmd: 'b1' },
      },
    ],
  };

  const report = collectOverlayLaunchersWithReport(
    createFgaInterface(),
    library,
    globalDefaults,
    translate,
    undefined,
    {
      activeServer: 'Cn',
      maxSinglePipelineBytes: 8_192,
      maxPipelineBytes: 512 * 1024,
    },
  );

  assert.ok(report.skippedOversizedCount >= 1);
  assert.ok(report.warnings.some((w) => w.includes('oversized-one')));
  assert.ok(!report.launchers.some((t) => t.id.endsWith('/oversized-one')));
  assert.ok(report.launchers.some((t) => t.id === 'Cn/Battle/normal-one'));
  assert.equal(report.publishedCount, report.launchers.length);

  // Every emitted field and choice has a non-empty label.
  for (const tmpl of report.launchers) {
    for (const field of tmpl.fields) {
      assert.ok(field.label.trim().length > 0, `empty label on ${tmpl.id}.${field.key}`);
      for (const choice of field.choices ?? []) {
        assert.ok(choice.label.trim().length > 0, `empty choice label on ${tmpl.id}.${field.key}`);
      }
    }
  }
});
