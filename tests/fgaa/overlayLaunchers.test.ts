import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectOverlayLaunchers,
  collectOverlayLaunchersWithReport,
  DEFAULT_MAX_OVERLAY_LAUNCHERS,
  hasTrackedMaterials,
  resolveOverlayCeBombRarityUi,
  resolveOverlayFieldLabel,
  resolveOverlayModeLabel,
  resolveOverlayRefillShortLabel,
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

  // Every server retains all 7 non-Battle modes (49 total).
  const nonBattle = templates.filter((t) => t.mode !== 'Battle');
  assert.equal(nonBattle.length, taskServers.length * 7);
  for (const server of taskServers) {
    assert.equal(nonBattle.filter((t) => t.server === server).length, 7);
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

  // Tight cap: 49 non-Battle + 20 Cn Any + 1 Kr explicit = 70; set maxTemplates = 70.
  const templates = collectOverlayLaunchers(
    createFgaInterface(),
    library,
    globalDefaults,
    translate,
    undefined,
    {
      activeServer: 'Cn',
      maxTemplates: 70,
    },
  );

  assert.equal(templates.length, 70);
  assert.ok(templates.some((t) => t.id === 'Kr/Battle/kr-only'));
  assert.equal(templates.filter((t) => t.mode === 'Battle' && t.server === 'Cn').length, 20);
});

test('enriches launcher templates with subtitle and meaningful badges without redundant Battle tag (O-P2-2)', () => {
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
      {
        id: 'bare-entry',
        data: {
          autoskill_name: 'Plain 3T',
          battle_config_server: 'Cn',
          autoskill_cmd: 'a1',
        },
      },
      {
        id: 'party-only-entry',
        data: {
          autoskill_name: 'Party 3 Farm',
          autoskill_party: '2',
          battle_config_server: 'Cn',
          autoskill_cmd: 'a1',
        },
      },
      {
        id: 'raid-only-entry',
        data: {
          autoskill_name: 'Barbatos',
          add_raid_delay: true,
          battle_config_server: 'Cn',
          autoskill_cmd: 'a1',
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
  assert.ok(!jpBattle.badges?.includes('Battle'), 'must not prepend redundant Battle badge');
  assert.match(jpBattle.badges?.[0] ?? '', /^Cond\. \d+T$/);
  assert.ok(jpBattle.badges?.includes('Card pick'));
  assert.ok(jpBattle.badges?.includes('Party 5'));
  assert.ok(jpBattle.badges?.includes('Raid'));
  assert.ok((jpBattle.badges?.length ?? 0) <= 5);

  // Bare battle config without notes/party/features omits redundant subtitle and badges
  const bareBattle = templates.find((t) => t.id === 'Cn/Battle/bare-entry')!;
  assert.ok(bareBattle);
  assert.equal(bareBattle.subtitle, undefined);
  assert.equal(bareBattle.badges, undefined);

  // Battle config with party but no notes shows Party N directly without "Battle · " prefix
  const partyOnly = templates.find((t) => t.id === 'Cn/Battle/party-only-entry')!;
  assert.ok(partyOnly);
  assert.equal(partyOnly.subtitle, 'Party 3');
  assert.deepEqual(partyOnly.badges, ['Party 3']);

  // Battle config with raid flag surfaces Raid as badges[0]
  const raidOnly = templates.find((t) => t.id === 'Cn/Battle/raid-only-entry')!;
  assert.ok(raidOnly);
  assert.equal(raidOnly.subtitle, undefined);
  assert.deepEqual(raidOnly.badges, ['Raid']);

  const fp = templates.find((t) => t.id === 'Cn/FP/default')!;
  assert.equal(fp.label, 'FP summon');
  assert.equal(fp.subtitle, 'Auto-summon Friend Points');

  const claimMailbox = templates.find((t) => t.id === 'Cn/ClaimMailbox/default')!;
  assert.ok(claimMailbox);
  assert.equal(claimMailbox.subtitle, 'Claim regular Present Box gifts from Home');
  assert.deepEqual(
    claimMailbox.fields.map((f) => ({ key: f.key, kind: f.kind, value: f.value })),
    [{ key: 'claim_exchange_tickets', kind: 'boolean', value: false }],
  );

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

test('O-P0-1: omits material limit fields when battle config has no tracked materials and keeps them when tracked', () => {
  const library: BattleLibrary = {
    version: 1,
    entries: [
      {
        id: 'no-mats',
        data: { autoskill_name: 'No Mats 3T', battle_config_server: 'Cn', autoskill_cmd: 'a1' },
      },
      {
        id: 'legacy-mats',
        data: {
          autoskill_name: 'Legacy Mats 3T',
          battle_config_server: 'Cn',
          autoskill_cmd: 'a1',
          battle_config_mat: ['Proof'],
        },
      },
      {
        id: 'chaldea-mats',
        data: {
          autoskill_name: 'Chaldea Mats 3T',
          battle_config_server: 'Cn',
          autoskill_cmd: 'a1',
          [chaldeaConfigKey]: {
            version: 1,
            region: 'cn',
            itemIds: [6516],
          },
        },
      },
      {
        id: 'chaldea-empty-overrides-legacy',
        data: {
          autoskill_name: 'Cleared Mats 3T',
          battle_config_server: 'Cn',
          autoskill_cmd: 'a1',
          battle_config_mat: ['Bone'],
          [chaldeaConfigKey]: {
            version: 1,
            region: 'cn',
            itemIds: [],
          },
        },
      },
    ],
  };

  assert.equal(hasTrackedMaterials(library.entries[0].data), false);
  assert.equal(hasTrackedMaterials(library.entries[1].data), true);
  assert.equal(hasTrackedMaterials(library.entries[2].data), true);
  assert.equal(hasTrackedMaterials(library.entries[3].data), false);

  const templates = collectOverlayLaunchers(
    createFgaInterface(),
    library,
    globalDefaults,
    translate,
    undefined,
    { activeServer: 'Cn' },
  );

  const fieldKeys = (id: string) =>
    templates.find((t) => t.id === `Cn/Battle/${id}`)!.fields.map((f) => f.key);

  assert.ok(!fieldKeys('no-mats').includes('should_limit_mats'));
  assert.ok(!fieldKeys('no-mats').includes('limit_mats'));
  assert.ok(fieldKeys('no-mats').includes('should_limit_runs'));
  assert.ok(fieldKeys('no-mats').includes('should_limit_ces'));

  assert.ok(fieldKeys('legacy-mats').includes('should_limit_mats'));
  assert.ok(fieldKeys('legacy-mats').includes('limit_mats'));

  assert.ok(fieldKeys('chaldea-mats').includes('should_limit_mats'));
  assert.ok(fieldKeys('chaldea-mats').includes('limit_mats'));

  assert.ok(!fieldKeys('chaldea-empty-overrides-legacy').includes('should_limit_mats'));
  assert.ok(!fieldKeys('chaldea-empty-overrides-legacy').includes('limit_mats'));
});

test('O-P0-1: emits compact 5-locale short refill chip labels in battle templates', () => {
  const verboseByLocale: Record<string, Record<string, string>> = {
    'zh-CN': {
      none: '不补充',
      Copper: '赤铜苹果',
      Bronze: '青铜苹果',
      Silver: '白银苹果',
      Gold: '黄金苹果',
      SQ: '圣晶石',
    },
    'zh-TW': {
      none: '不補充',
      Copper: '赤銅果實',
      Bronze: '青銅果實',
      Silver: '白銀果實',
      Gold: '黃金果實',
      SQ: '聖晶石',
    },
    'en-US': {
      none: 'None',
      Copper: 'Copper apple',
      Bronze: 'Bronze apple',
      Silver: 'Silver apple',
      Gold: 'Gold apple',
      SQ: 'Saint Quartz',
    },
    'ja-JP': {
      none: '回復しない',
      Copper: '赤銅の果実',
      Bronze: '青銅の果実',
      Silver: '白銀の果実',
      Gold: '黄金の果実',
      SQ: '聖晶石',
    },
    'ko-KR': {
      none: '회복 안 함',
      Copper: '적동색 과일',
      Bronze: '청동색 과일',
      Silver: '백은색 과일',
      Gold: '황금색 과일',
      SQ: '성정석',
    },
  };
  const expectedShort: Record<string, Record<string, string>> = {
    'zh-CN': { none: '不吃', Copper: '赤铜', Bronze: '青铜', Silver: '银果', Gold: '金果', SQ: '圣晶石' },
    'zh-TW': { none: '不吃', Copper: '赤銅', Bronze: '青銅', Silver: '銀果', Gold: '金果', SQ: '聖晶石' },
    'en-US': { none: 'None', Copper: 'Copper', Bronze: 'Bronze', Silver: 'Silver', Gold: 'Gold', SQ: 'SQ' },
    'ja-JP': { none: 'なし', Copper: '赤銅', Bronze: '青銅', Silver: '銀果', Gold: '金果', SQ: '聖晶石' },
    'ko-KR': { none: '안 함', Copper: '적동', Bronze: '청동', Silver: '백은', Gold: '황금', SQ: '성정석' },
  };

  const library: BattleLibrary = {
    version: 1,
    entries: [{ id: 'team-1', data: { autoskill_name: 'Team', battle_config_server: 'Cn', autoskill_cmd: 'a1' } }],
  };
  const allowSq = { ...globalDefaults, hide_sq_in_ap_resources: false };

  for (const [locale, verbose] of Object.entries(verboseByLocale)) {
    const tr = (key: string, fallback?: string) => {
      if (key.startsWith('tasks.refill.')) {
        const res = key.slice('tasks.refill.'.length);
        return verbose[res] ?? fallback ?? key;
      }
      return fallback ?? key;
    };
    const templates = collectOverlayLaunchers(createFgaInterface(), library, allowSq, tr, undefined, {
      activeServer: 'Cn',
    });
    const battle = templates.find((t) => t.id === 'Cn/Battle/team-1')!;
    const refillField = battle.fields.find((f) => f.key === 'refill_resource')!;
    assert.deepEqual(
      Object.fromEntries(refillField.choices!.map((c) => [c.value, c.label])),
      expectedShort[locale],
      `short refill labels mismatch for ${locale}`,
    );
  }
  assert.equal(resolveOverlayRefillShortLabel('Gold', 'Custom Gold'), 'Custom Gold');
});

test('H-P1-5: rewrites Lottery and PresentBox gold ember field labels to plain 5-locale copy', () => {
  const verboseByLocale: Record<string, { set: string; total: string }> = {
    'zh-CN': { set: '每组金种火数量上限', total: '金种火总数上限' },
    'zh-TW': { set: '每組金種火數量上限', total: '金種火總數上限' },
    'en-US': { set: 'Maximum gold ember stack', total: 'Maximum total gold embers' },
    'ja-JP': { set: '金種火 1 枠あたりの最大数', total: '金種火の合計上限数' },
    'ko-KR': { set: '금종화 묶음당 최대 수량', total: '금종화 총 수량 상한' },
  };
  const expectedPlain: Record<string, { set: string; total: string }> = {
    'zh-CN': { set: '单格最多领几张金种火', total: '总共最多领几张金种火' },
    'zh-TW': { set: '單格最多領幾張金種火', total: '總共最多領幾張金種火' },
    'en-US': { set: 'Max gold embers per slot', total: 'Max total gold embers' },
    'ja-JP': { set: '1枠の金種火の最大受取数', total: '金種火の合計最大受取数' },
    'ko-KR': { set: '한 칸당 최대 금종화 수', total: '총 최대 금종화 수량' },
  };

  const library: BattleLibrary = { version: 1, entries: [] };
  for (const [locale, verbose] of Object.entries(verboseByLocale)) {
    const tr = (key: string, fallback?: string) => {
      if (key === 'tasks.max_gold_ember_set_size') return verbose.set;
      if (key === 'tasks.max_gold_ember_total_count') return verbose.total;
      return fallback ?? key;
    };
    const templates = collectOverlayLaunchers(createFgaInterface(), library, globalDefaults, tr, undefined, {
      activeServer: 'Cn',
    });
    for (const mode of ['Lottery', 'PresentBox'] as const) {
      const tpl = templates.find((t) => t.id === `Cn/${mode}/default`)!;
      assert.equal(
        tpl.fields.find((f) => f.key === 'max_gold_ember_set_size')?.label,
        expectedPlain[locale].set,
        `${locale} ${mode} set size label mismatch`,
      );
      assert.equal(
        tpl.fields.find((f) => f.key === 'max_gold_ember_total_count')?.label,
        expectedPlain[locale].total,
        `${locale} ${mode} total count label mismatch`,
      );
    }
  }
  assert.equal(resolveOverlayFieldLabel('max_gold_ember_set_size', 'Custom Label'), 'Custom Label');
});

test('O-P2-1 & O-P2-3: CEBomb preserves integer 1..2 schema, attaches 5-locale dual-pill labels, and unifies colloquial mode copy', () => {
  const locales = {
    'zh-CN': {
      modeVerbose: '制作礼装炸弹',
      modeExpected: '礼装搓丸子',
      fieldVerbose: '礼装炸弹目标星级',
      fieldExpected: '目标礼装星级',
      star1: '1★ 礼装',
      star2: '2★ 礼装',
    },
    'zh-TW': {
      modeVerbose: '製作禮裝炸彈',
      modeExpected: '禮裝搓丸子',
      fieldVerbose: '禮裝炸彈目標星級',
      fieldExpected: '目標禮裝星級',
      star1: '1★ 禮裝',
      star2: '2★ 禮裝',
    },
    'en-US': {
      modeVerbose: 'CE bomb',
      modeExpected: 'CE bomb',
      fieldVerbose: 'CE bomb target rarity',
      fieldExpected: 'CE bomb target rarity',
      star1: '1★ CE',
      star2: '2★ CE',
    },
    'ja-JP': {
      modeVerbose: '礼装経験値作成',
      modeExpected: '礼装経験値作成',
      fieldVerbose: '礼装経験値カード作成の目標レアリティ',
      fieldExpected: '礼装経験値カード作成の目標レアリティ',
      star1: '★1 礼装',
      star2: '★2 礼装',
    },
    'ko-KR': {
      modeVerbose: '예장 폭탄 제작',
      modeExpected: '예장 폭탄 제작',
      fieldVerbose: '예장 폭탄 목표 레어도',
      fieldExpected: '예장 폭탄 목표 레어도',
      star1: '1★ 예장',
      star2: '2★ 예장',
    },
  } as const;

  const library: BattleLibrary = { version: 1, entries: [] };
  for (const [locale, spec] of Object.entries(locales)) {
    const tr = (key: string, fallback?: string) => {
      if (key === 'tasks.modes.CEBomb') return spec.modeVerbose;
      if (key === 'tasks.ce_bomb_target_rarity') return spec.fieldVerbose;
      return fallback ?? key;
    };
    const templates = collectOverlayLaunchers(createFgaInterface(), library, globalDefaults, tr, undefined, {
      activeServer: 'Cn',
    });
    const ceBomb = templates.find((t) => t.id === 'Cn/CEBomb/default')!;
    assert.ok(ceBomb, `missing CEBomb template for ${locale}`);
    assert.equal(ceBomb.label, spec.modeExpected, `mode label mismatch for ${locale}`);
    const rarityField = ceBomb.fields.find((f) => f.key === 'ce_bomb_target_rarity')!;
    assert.equal(rarityField.kind, 'number');
    assert.equal(rarityField.value, 1);
    assert.equal(rarityField.min, 1);
    assert.equal(rarityField.max, 2);
    assert.equal(rarityField.label, spec.fieldExpected);
    assert.deepEqual(rarityField.ceBombRarityUi, {
      star1Label: spec.star1,
      star2Label: spec.star2,
    });
  }
  assert.equal(resolveOverlayModeLabel('CEBomb', 'Custom CE'), 'Custom CE');
  assert.deepEqual(
    resolveOverlayCeBombRarityUi('Unknown label', (_key, fallback) => fallback ?? ''),
    { star1Label: '1★ CE', star2Label: '2★ CE' },
  );
});
