import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  chunkBattlePointPhases,
  formatUnlockReleaseDates,
} from '../../src/fgaa/chaldea/wikiHelpers.ts';
import type {
  WikiBattlePoint,
  WikiNpDetail,
  WikiServantDetail,
  WikiSkillDetail,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';
import {
  clearChaldeaDetailCaches,
  fetchServantDetail,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';
import {
  wikiEnUS,
  wikiJaJP,
  wikiKoKR,
  wikiZhCN,
  wikiZhTW,
} from '../../src/fgaa/chaldea/wikiI18n.ts';

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
    },
  });
}

let server: ViteDevServer;
let WikiDetailViews: typeof import('../../src/fgaa/chaldea/WikiDetailViews.tsx');

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  WikiDetailViews = (await server.ssrLoadModule(
    '/src/fgaa/chaldea/WikiDetailViews.tsx',
  )) as typeof import('../../src/fgaa/chaldea/WikiDetailViews.tsx');
});

after(async () => {
  if (server) {
    await server.close();
  }
});

function makeSkill(overrides: Partial<WikiSkillDetail> = {}): WikiSkillDetail {
  return {
    id: 100001,
    slot: 1,
    strengthStatus: 1,
    priority: 1,
    name: '测试技能',
    originalName: 'テストスキル',
    icon: null,
    coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
    detail: '测试技能描述',
    effects: [
      {
        label: '攻击力提升',
        target: '自身',
        values: ['20%', '21%', '22%', '23%', '24%', '25%', '26%', '27%', '28%', '30%'],
        isOc: false,
      },
    ],
    ...overrides,
  };
}

function makeNp(overrides: Partial<WikiNpDetail> = {}): WikiNpDetail {
  return {
    id: 100102,
    slot: 1,
    strengthStatus: 2,
    priority: 2,
    card: 2,
    rank: 'A++',
    npTypeLabel: '对城宝具',
    npCategory: 'aoe',
    name: '誓约胜利之剑',
    originalName: '約束された勝利の剣',
    ruby: 'Excalibur',
    detail: '对敌方全体发动强力攻击',
    npHits: 1,
    effects: [
      {
        label: '宝具倍率',
        target: '敌方全体',
        values: ['400%', '500%', '550%', '575%', '600%'],
        isOc: false,
      },
    ],
    ...overrides,
  };
}

test('chunkBattlePointPhases chunks and pads rows cleanly for desktop (10) and mobile (5)', () => {
  const ten = Array.from({ length: 10 }, (_, i) => i + 1);
  assert.deepEqual(chunkBattlePointPhases(ten, 10), [ten]);
  assert.deepEqual(chunkBattlePointPhases(ten, 5), [
    [1, 2, 3, 4, 5],
    [6, 7, 8, 9, 10],
  ]);

  const seven = [1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(chunkBattlePointPhases(seven, 5), [
    [1, 2, 3, 4, 5],
    [6, 7, null, null, null],
  ]);
  assert.deepEqual(chunkBattlePointPhases([], 5), []);
});

test('formatUnlockReleaseDates outputs JP + regional date and never duplicates JP', () => {
  assert.deepEqual(
    formatUnlockReleaseDates({
      jpReleaseDate: '2020-08-10',
      regionReleaseDate: '2021-08-10',
      regionReleaseRegion: 'CN',
    }),
    ['JP 2020-08-10', 'CN 2021-08-10'],
  );
  assert.deepEqual(
    formatUnlockReleaseDates({
      jpReleaseDate: '2020-08-10',
      regionReleaseDate: '2020-08-10',
      regionReleaseRegion: 'JP',
    }),
    ['JP 2020-08-10'],
  );
  assert.deepEqual(
    formatUnlockReleaseDates({
      jpReleaseDate: '2026-08-09',
    }),
    ['JP 2026-08-09'],
  );
  assert.deepEqual(formatUnlockReleaseDates(undefined), []);
});

test('BattlePointPhaseTable renders responsive 10-col desktop & 5-col mobile grids for No.417 and compact grid for No.475', () => {
  const ereshBp: WikiBattlePoint = {
    id: 3300200,
    name: '御主好感度',
    originalName: 'マスター好感度',
    isPercentage: false,
    phases: [
      { phase: 1, value: 0, displayValue: '0', name: 'Mate', originalName: 'Mate' },
      { phase: 2, value: 10, displayValue: '10', name: 'Mate', originalName: 'Mate' },
      { phase: 3, value: 20, displayValue: '20', name: 'Mate', originalName: 'Mate' },
      { phase: 4, value: 30, displayValue: '30', name: 'Buddy', originalName: 'Buddy' },
      { phase: 5, value: 40, displayValue: '40', name: 'Buddy', originalName: 'Buddy' },
      { phase: 6, value: 50, displayValue: '50', name: 'Buddy', originalName: 'Buddy' },
      { phase: 7, value: 60, displayValue: '60', name: 'Darling', originalName: 'Darling' },
      { phase: 8, value: 70, displayValue: '70', name: 'Darling', originalName: 'Darling' },
      { phase: 9, value: 80, displayValue: '80', name: 'Darling', originalName: 'Darling' },
      { phase: 10, value: 90, displayValue: '90', name: 'Destiny', originalName: 'Destiny' },
    ],
  };

  const html417 = renderToStaticMarkup(
    React.createElement(WikiDetailViews.BattlePointPhaseTable, { battlePoints: [ereshBp] }),
  );
  assert.match(html417, /专属计量槽/);
  assert.match(html417, /御主好感度/);
  assert.match(html417, /マスター好感度/);
  assert.match(html417, /Lv1/);
  assert.match(html417, /Lv10/);
  assert.match(html417, /Destiny/);
  assert.match(html417, /hidden sm:block/);
  assert.match(html417, /sm:hidden/);

  const beniBp: WikiBattlePoint = {
    id: 705300,
    name: '满腹槽',
    originalName: 'まんぷくゲージ',
    isPercentage: true,
    phases: [
      { phase: 1, value: 0, displayValue: '0%', name: '空腹', originalName: '空腹' },
      { phase: 2, value: 500, displayValue: '50%', name: '五分目', originalName: '五分目' },
      { phase: 3, value: 750, displayValue: '75%', name: '八分目', originalName: '八分目' },
      { phase: 4, value: 1000, displayValue: '100%', name: '满腹', originalName: '満腹' },
    ],
  };

  const html475 = renderToStaticMarkup(
    React.createElement(WikiDetailViews.BattlePointPhaseTable, { battlePoints: [beniBp] }),
  );
  assert.match(html475, /满腹槽/);
  assert.match(html475, /50%/);
  assert.match(html475, /100%/);
  assert.match(html475, /五分目/);
  assert.match(html475, /满腹/);
  // <= 5 phases does not need responsive split
  assert.doesNotMatch(html475, /hidden sm:block/);
});

test('actIndividuality castConditions render as first row in EffectValueTable after skill detail', () => {
  const bondCeSkill = makeSkill({
    id: 990338,
    name: '星之王冠',
    originalName: '星の王冠',
    detail: '礼装说明文本',
    castConditions: ['仅阿尔托莉雅·潘德拉贡(Saber)装备时生效'],
  });
  const ceHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.CeSkillSections, { skills: [bondCeSkill] }),
  );
  assert.match(ceHtml, /生效限制/);
  assert.match(ceHtml, /仅阿尔托莉雅·潘德拉贡\(Saber\)装备时生效/);
  assert.ok(ceHtml.indexOf('礼装说明文本') < ceHtml.indexOf('仅阿尔托莉雅'));

  const traitSkill = makeSkill({
    id: 200001,
    detail: '主动技能说明文本',
    castConditions: ['仅持有龙/非魔性特性时生效', 'NP≥100%'],
    effects: [{ label: '攻击力提升', target: '自身', values: ['20%'], isOc: false }],
  });
  const skHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.GroupedActiveSkillCard, {
      slot: 1,
      versions: [traitSkill],
    }),
  );
  assert.match(skHtml, /生效限制/);
  assert.match(skHtml, /仅持有龙\/非魔性特性时生效/);
  assert.match(skHtml, /使用条件/);
  assert.match(skHtml, /NP≥100%/);
  // Cast conditions must appear AFTER skill detail and BEFORE the first effect row
  assert.ok(skHtml.indexOf('主动技能说明文本') < skHtml.indexOf('NP≥100%'));
  assert.ok(skHtml.indexOf('NP≥100%') < skHtml.indexOf('攻击力提升'));

  const np = makeNp({
    detail: '宝具说明文本',
    castConditions: ['仅持有神性特性时生效'],
  });
  const npHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: [np] }),
  );
  assert.match(npHtml, /仅持有神性特性时生效/);
  assert.ok(npHtml.indexOf('宝具说明文本') < npHtml.indexOf('仅持有神性特性时生效'));
});

test('questRelease JP & region dates render alongside unlockCondition summary in skills and NPs', () => {
  const sk = makeSkill({
    id: 756450,
    unlockCondition: {
      condQuestId: 94052299,
      condLimitCount: 1,
      summary: '通关关卡 94052299（强化关卡 阿尔托莉雅·潘德拉贡 2） · 灵基再临 1',
      jpReleaseDate: '2020-08-10',
      regionReleaseDate: '2021-08-10',
      regionReleaseRegion: 'CN',
    },
  });
  const skHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.GroupedActiveSkillCard, { slot: 2, versions: [sk] }),
  );
  assert.match(skHtml, /解锁要求：通关关卡 94052299/);
  assert.match(skHtml, /实装 JP 2020-08-10/);
  assert.match(skHtml, /实装 CN 2021-08-10/);

  const np = makeNp({
    unlockCondition: {
      condQuestId: 91601501,
      summary: '通关关卡 91601501（卫宫〔Assassin〕 幕间）',
      jpReleaseDate: '2017-11-02',
      regionReleaseDate: '2017-11-02',
      regionReleaseRegion: 'NA',
    },
  });
  const npHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: [np] }),
  );
  assert.match(npHtml, /解锁要求：通关关卡 91601501/);
  assert.match(npHtml, /实装 JP 2017-11-02/);
  assert.match(npHtml, /实装 NA 2017-11-02/);
});

test('ascensionAdd overwriteSkillName variants render condition summaries on toggle chips', () => {
  const kondoSkill = makeSkill({
    id: 2563550,
    name: '长曾祢虎彻 A',
    originalName: '長曽祢虎徹 A',
    nameVariants: [
      {
        name: '真打·虎彻 A',
        originalName: '真打・虎徹 A',
        nameUntranslated: false,
        condSummary: '灵基 1&2&3&4 · 灵衣「白之虎彻」',
      },
    ],
  });
  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.GroupedActiveSkillCard, {
      slot: 1,
      versions: [kondoSkill],
    }),
  );
  assert.match(html, /条件名称：/);
  assert.match(html, /真打·虎彻 A（灵基 1&amp;2&amp;3&amp;4 · 灵衣「白之虎彻」）/);
});

test('P2.4: splitConditionTokens classifies HP越低越高(HP 100%~0%) and runtime active tokens separately from pre-conditions', () => {
  assert.deepEqual(
    WikiDetailViews.splitConditionTokens(
      '仅〔龙〕 · 前置效果成功时 · HP越低越高(HP 100%~0%) · HP=100%时生效 · 受击解除',
    ),
    {
      pre: ['仅〔龙〕', '前置效果成功时'],
      active: ['HP越低越高(HP 100%~0%)', 'HP=100%时生效', '受击解除'],
    },
  );
  assert.deepEqual(
    WikiDetailViews.splitConditionTokens('场地〔水边〕 · 前置触发时 · HP≤50%时生效 · HP越低越高'),
    {
      pre: ['场地〔水边〕', '前置触发时'],
      active: ['HP≤50%时生效', 'HP越低越高'],
    },
  );
});

test('P2.4: TargetBadge styles all Rust target labels cleanly without falling back to neutral default', () => {
  const cases: Array<{ target: string; colorRe: RegExp }> = [
    { target: '助战从者', colorRe: /text-cyan-/ },
    { target: '己方HP最低单体', colorRe: /text-blue-/ },
    { target: '场地', colorRe: /text-emerald-/ },
    { target: '条件分支', colorRe: /text-fuchsia-/ },
    { target: '最前己方', colorRe: /text-blue-/ },
    { target: '最末己方', colorRe: /text-blue-/ },
    { target: '自身前方己方', colorRe: /text-blue-/ },
    { target: '自身后方己方', colorRe: /text-blue-/ },
    { target: '除目标外敌方单体', colorRe: /text-red-/ },
    { target: '敌方范围', colorRe: /text-red-/ },
    { target: '除自身外敌我全体', colorRe: /text-purple-/ },
    { target: '敌我随机', colorRe: /text-purple-/ },
    { target: '手牌随机1张', colorRe: /text-amber-/ },
  ];
  for (const { target, colorRe } of cases) {
    const html = renderToStaticMarkup(
      React.createElement(WikiDetailViews.TargetBadge, { target }),
    );
    assert.ok(html.includes(target), `expected TargetBadge to contain ${target}`);
    assert.match(html, colorRe, `expected TargetBadge(${target}) to match ${colorRe}`);
    assert.doesNotMatch(html, /bg-bg-tertiary/, `TargetBadge(${target}) should not use neutral fallback`);
  }
});

test('P2.2: nameVariants, scriptNotes, selectOptions, and AI pickField render consistently on Passive, Overwrite, ExtraPassive, Append, CE, and CC cards', () => {
  const makeRichSkill = (id: number, overrides: Partial<WikiSkillDetail> = {}): WikiSkillDetail =>
    makeSkill({
      id,
      name: '基础技能名',
      originalName: 'ベーススキル',
      detail: '基础说明',
      scriptNotes: ['特殊脚本注记'],
      nameVariants: [
        {
          name: '変身後スキル',
          originalName: '変身後スキル',
          nameUntranslated: true,
          condSummary: '霊基3段階',
        },
      ],
      selectOptions: {
        title: '選択肢タイトル',
        titleUntranslated: true,
        buttons: [
          { index: 1, name: '選択肢A', originalName: '選択肢A', nameUntranslated: true },
          { index: 2, name: '選択肢B', originalName: '選択肢B', nameUntranslated: true },
        ],
      },
      effects: [
        {
          label: '攻击力提升',
          target: '自身',
          values: ['10%'],
          isOc: false,
          optionKind: 'select',
          optionGroup: 1,
        },
      ],
      ...overrides,
    });

  // 1. Class Passive: single effect WITH selectOptions must still become complex & render EffectValueTable + scriptNotes + nameVariants
  const classPassive = makeRichSkill(5101, {
    effects: [{ label: '弱化耐性提升', target: '自身', values: ['20%'], isOc: false }],
  });
  const passiveHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.ClassPassiveSkillCard, {
      skill: classPassive,
      trFields: {
        'passive:5101:variant:0': '变身后被动',
        'passive:5101:select:title': '被动分支标题',
        'passive:5101:select:btn:1': '分支甲',
      },
    }),
  );
  assert.match(passiveHtml, /sm:col-span-2/);
  assert.match(passiveHtml, /特殊脚本注记/);
  assert.match(passiveHtml, /条件名称：/);
  assert.match(passiveHtml, /变身后被动/);
  assert.match(passiveHtml, /被动分支标题/);
  assert.match(passiveHtml, /分支甲/);

  // 2. Overwrite Class Passive
  const overwritePassive = makeRichSkill(5102);
  const overwriteHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.OverwritePassiveSkillCard, {
      skill: overwritePassive,
      trFields: {
        'passive:5102:variant:0': '覆写被动变体',
        'passive:5102:select:title': '覆写可选标题',
        'passive:5102:select:btn:1': '覆写选项1',
      },
    }),
  );
  assert.match(overwriteHtml, /特殊脚本注记/);
  assert.match(overwriteHtml, /覆写被动变体/);
  assert.match(overwriteHtml, /可选效果：覆写可选标题/);
  assert.match(overwriteHtml, /覆写选项1/);

  // 3. Extra Passive (fixed, main, event)
  for (const variant of ['fixed', 'main', 'event'] as const) {
    const epSkill = makeRichSkill(5200);
    const epHtml = renderToStaticMarkup(
      React.createElement(WikiDetailViews.ExtraPassiveSkillCard, {
        entry: {
          category: variant,
          eventId: 9001,
          eventName: '测试活动',
          isExpired: false,
          skill: epSkill,
        },
        variant,
        trFields: {
          'extra:5200:variant:0': '额外被动变体',
          'extra:5200:select:title': '额外可选标题',
          'extra:5200:select:btn:1': '额外选项1',
        },
      }),
    );
    assert.match(epHtml, /特殊脚本注记/);
    assert.match(epHtml, /额外被动变体/);
    assert.match(epHtml, /可选效果：额外可选标题/);
    assert.match(epHtml, /额外选项1/);
  }

  // 4. Append Skill
  const appendSkill = makeRichSkill(5301);
  const appendHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.AppendSkillCard, {
      skill: appendSkill,
      index: 0,
      trFields: {
        'append:5301:variant:0': '附加技能变体',
        'append:5301:select:title': '附加可选标题',
        'append:5301:select:btn:1': '附加选项1',
      },
    }),
  );
  assert.match(appendHtml, /特殊脚本注记/);
  assert.match(appendHtml, /附加技能变体/);
  assert.match(appendHtml, /可选效果：附加可选标题/);
  assert.match(appendHtml, /附加选项1/);

  // 5. CE Skill
  const ceSkill = makeRichSkill(5401);
  const ceHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.CeSkillSections, {
      skills: [ceSkill],
      trFields: {
        'ce:skill:5401:variant:0': '礼装变体名',
        'ce:skill:5401:select:title': '礼装可选标题',
        'ce:skill:5401:select:btn:1': '礼装选项1',
      },
    }),
  );
  assert.match(ceHtml, /特殊脚本注记/);
  assert.match(ceHtml, /礼装变体名/);
  assert.match(ceHtml, /可选效果：礼装可选标题/);
  assert.match(ceHtml, /礼装选项1/);

  // 6. Command Code Skill
  const ccSkill = makeRichSkill(5501);
  const ccHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.CommandCodeSkillCard, {
      skill: ccSkill,
      trFields: {
        'skill:5501:variant:0': '纹章变体名',
        'skill:5501:select:title': '纹章可选标题',
        'skill:5501:select:btn:1': '纹章选项1',
      },
    }),
  );
  assert.match(ccHtml, /特殊脚本注记/);
  assert.match(ccHtml, /纹章变体名/);
  assert.match(ccHtml, /可选效果：纹章可选标题/);
  assert.match(ccHtml, /纹章选项1/);
});

test('P1 UI polish: support NP Hits and Hit distribution render with line-through opacity-70 while AOE/ST NPs render normally', () => {
  const supportNp = makeNp({
    id: 200101,
    npCategory: 'support',
    name: '已然遥远的理想之城',
    npHits: 1,
    npDistribution: [100],
  });
  const supportHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: [supportNp] }),
  );
  assert.match(supportHtml, /class="line-through opacity-70"[^>]*>1 Hits</);
  assert.match(supportHtml, /class="font-mono line-through opacity-70[^"]*"[^>]*>100%</);

  const aoeNp = makeNp({
    id: 200102,
    npCategory: 'aoe',
    npHits: 3,
    npDistribution: [20, 30, 50],
  });
  const aoeHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: [aoeNp] }),
  );
  assert.match(aoeHtml, /3 Hits/);
  assert.doesNotMatch(aoeHtml, /line-through/);

  const stNp = makeNp({
    id: 200103,
    npCategory: 'st',
    npHits: 5,
    npDistribution: [10, 15, 20, 25, 30],
  });
  const stHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: [stNp] }),
  );
  assert.match(stHtml, /5 Hits/);
  assert.doesNotMatch(stHtml, /line-through/);
});

test('Region default skill & NP display: CN opens on base version (index 0) and marks future JP upgrade unreleased', () => {
  const cnBaseSkill = makeSkill({
    id: 300101,
    strengthStatus: 1,
    priority: 1,
    name: '魔力放出 A',
    detail: '国服强化前技能描述',
    isDefault: true,
    releasedInRegion: true,
    effects: [{ label: 'Buster指令卡性能提升', target: '自身', values: ['30%'], isOc: false }],
  });
  const jpUpgradedSkill = makeSkill({
    id: 300102,
    strengthStatus: 2,
    priority: 2,
    name: '赤龙之息 A+',
    detail: '日服强化后技能描述',
    isDefault: false,
    releasedInRegion: false,
    effects: [{ label: 'Buster指令卡性能提升', target: '自身', values: ['50%'], isOc: false }],
  });

  const cnVersions = [cnBaseSkill, jpUpgradedSkill];
  assert.equal(WikiDetailViews.resolveDefaultSkillVersionIndex(cnVersions), 0);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(cnVersions, 0, true), false);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(cnVersions, 1, true), true);

  const skillHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.GroupedActiveSkillCard, {
      slot: 2,
      versions: cnVersions,
    }),
  );
  // Must render base CN version content, NOT JP upgraded content
  assert.match(skillHtml, /魔力放出 A/);
  assert.match(skillHtml, /国服强化前技能描述/);
  assert.doesNotMatch(skillHtml, /赤龙之息 A\+/);
  assert.doesNotMatch(skillHtml, /日服强化后技能描述/);
  // Must mark base tab active and future JP tab unreleased while keeping it switchable
  assert.match(skillHtml, /aria-pressed="true"[^>]*>强化前</);
  assert.match(skillHtml, /aria-pressed="false"[^>]*>强化后 · 未实装</);
  assert.match(skillHtml, /data-testid="wiki-version-current-region-badge"[^>]*>当前区服</);
  assert.doesNotMatch(skillHtml, /data-testid="wiki-version-unreleased-badge"/);

  // Derived fallback when `releasedInRegion` is omitted but CN sets `isDefault: true` on base version
  const cnSkillsWithoutFlag = [
    makeSkill({ id: 300111, strengthStatus: 1, priority: 1, name: '未强化技能', isDefault: true }),
    makeSkill({ id: 300112, strengthStatus: 2, priority: 2, name: '未来强化技能', isDefault: false }),
  ];
  assert.equal(WikiDetailViews.resolveDefaultSkillVersionIndex(cnSkillsWithoutFlag), 0);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(cnSkillsWithoutFlag, 1, true), true);

  // CN Noble Phantasm: base has isDefault: true, JP upgrade has releasedInRegion: false
  const cnBaseNp = makeNp({
    id: 400101,
    strengthStatus: 1,
    priority: 1,
    rank: 'A',
    name: '誓约胜利之剑（强化前）',
    detail: '国服强化前宝具描述',
    isDefault: true,
    releasedInRegion: true,
  });
  const jpUpgradedNp = makeNp({
    id: 400102,
    strengthStatus: 2,
    priority: 2,
    rank: 'A++',
    name: '誓约胜利之剑（强化后）',
    detail: '日服强化后宝具描述',
    isDefault: false,
    releasedInRegion: false,
  });

  const cnNpVersions = [cnBaseNp, jpUpgradedNp];
  assert.equal(WikiDetailViews.resolveDefaultNpVersionIndex(cnNpVersions), 0);
  const npHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: cnNpVersions }),
  );
  assert.match(npHtml, /誓约胜利之剑（强化前）/);
  assert.match(npHtml, /国服强化前宝具描述/);
  assert.doesNotMatch(npHtml, /誓约胜利之剑（强化后）/);
  assert.doesNotMatch(npHtml, /日服强化后宝具描述/);
  assert.match(npHtml, /aria-pressed="true"[^>]*>强化前</);
  assert.match(npHtml, /aria-pressed="false"[^>]*>强化后 · 未实装</);
  assert.match(npHtml, /data-testid="wiki-version-current-region-badge"[^>]*>当前区服</);
});

test('Region default skill & NP display: JP opens on strengthened version (index 1) without unreleased badges', () => {
  const baseSkill = makeSkill({
    id: 300201,
    strengthStatus: 1,
    priority: 1,
    name: '魔力放出 A',
    detail: '强化前技能描述',
    isDefault: false,
    releasedInRegion: true,
  });
  const jpUpgradedSkill = makeSkill({
    id: 300202,
    strengthStatus: 2,
    priority: 2,
    name: '赤龙之息 A+',
    detail: '强化后技能描述',
    isDefault: true,
    releasedInRegion: true,
  });

  const jpVersions = [baseSkill, jpUpgradedSkill];
  assert.equal(WikiDetailViews.resolveDefaultSkillVersionIndex(jpVersions), 1);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(jpVersions, 0, true), false);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(jpVersions, 1, true), false);

  const skillHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.GroupedActiveSkillCard, {
      slot: 2,
      versions: jpVersions,
    }),
  );
  assert.match(skillHtml, /赤龙之息 A\+/);
  assert.match(skillHtml, /强化后技能描述/);
  assert.doesNotMatch(skillHtml, /强化前技能描述/);
  assert.match(skillHtml, /aria-pressed="true"[^>]*>强化后</);
  assert.match(skillHtml, /aria-pressed="false"[^>]*>强化前</);
  assert.doesNotMatch(skillHtml, /未实装/);
  assert.doesNotMatch(skillHtml, /wiki-version-current-region-badge/);

  const baseNp = makeNp({
    id: 400201,
    strengthStatus: 1,
    priority: 1,
    name: '宝具（强化前）',
    detail: '强化前宝具描述',
    isDefault: false,
    releasedInRegion: true,
  });
  const jpUpgradedNp = makeNp({
    id: 400202,
    strengthStatus: 2,
    priority: 2,
    name: '宝具（强化后）',
    detail: '强化后宝具描述',
    isDefault: true,
    releasedInRegion: true,
  });
  const jpNpVersions = [baseNp, jpUpgradedNp];
  assert.equal(WikiDetailViews.resolveDefaultNpVersionIndex(jpNpVersions), 1);
  const npHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: jpNpVersions }),
  );
  assert.match(npHtml, /宝具（强化后）/);
  assert.match(npHtml, /强化后宝具描述/);
  assert.doesNotMatch(npHtml, /强化前宝具描述/);
  assert.match(npHtml, /aria-pressed="true"[^>]*>强化后</);
  assert.doesNotMatch(npHtml, /未实装/);
});

test('Region/version switching resets selected tab to new region default without stale state, and combatForm fallback respects releasedInRegion', () => {
  const cnVersions = [
    makeSkill({ id: 500101, strengthStatus: 1, priority: 1, isDefault: true, releasedInRegion: true }),
    makeSkill({ id: 500102, strengthStatus: 2, priority: 2, isDefault: false, releasedInRegion: false }),
  ];
  const jpVersions = [
    makeSkill({ id: 500101, strengthStatus: 1, priority: 1, isDefault: false, releasedInRegion: true }),
    makeSkill({ id: 500102, strengthStatus: 2, priority: 2, isDefault: true, releasedInRegion: true }),
  ];

  // 1. Initial mount in CN -> index 0
  const cnSig = WikiDetailViews.buildVersionSelectionSignature(cnVersions);
  const cnDefault = WikiDetailViews.resolveDefaultSkillVersionIndex(cnVersions);
  assert.equal(cnDefault, 0);
  let state = { sig: cnSig, idx: cnDefault };
  assert.equal(
    WikiDetailViews.resolveSelectedVersionIndex(state, cnSig, cnDefault, cnVersions.length),
    0,
  );

  // 2. User clicks unreleased JP preview tab (index 1) while staying in CN -> preserved on unrelated re-render
  state = { sig: cnSig, idx: 1 };
  const cnVersionsClone = cnVersions.map((v) => ({ ...v }));
  const cnCloneSig = WikiDetailViews.buildVersionSelectionSignature(cnVersionsClone);
  assert.equal(cnCloneSig, cnSig);
  assert.equal(
    WikiDetailViews.resolveSelectedVersionIndex(state, cnCloneSig, cnDefault, cnVersionsClone.length),
    1,
  );

  // 3. Switch region CN -> JP: signature changes immediately, selected index switches to JP default (1)
  const jpSig = WikiDetailViews.buildVersionSelectionSignature(jpVersions);
  const jpDefault = WikiDetailViews.resolveDefaultSkillVersionIndex(jpVersions);
  assert.notEqual(jpSig, cnSig);
  assert.equal(jpDefault, 1);
  assert.equal(
    WikiDetailViews.resolveSelectedVersionIndex(state, jpSig, jpDefault, jpVersions.length),
    1,
  );
  // Effect commits JP state, then user previews base tab (0) in JP
  state = { sig: jpSig, idx: 0 };
  assert.equal(
    WikiDetailViews.resolveSelectedVersionIndex(state, jpSig, jpDefault, jpVersions.length),
    0,
  );

  // 4. Switch region JP -> CN: signature changes immediately, selected index resets to CN default (0)
  // even if user had been on tab 1 in JP
  state = { sig: jpSig, idx: 1 };
  assert.equal(
    WikiDetailViews.resolveSelectedVersionIndex(state, cnSig, cnDefault, cnVersions.length),
    0,
  );

  // 5. Secondary combatForm slice without `isDefault` flags must still respect `releasedInRegion: false`
  const secondaryFormSkills = [
    makeSkill({ id: 500201, strengthStatus: 1, priority: 1, isDefault: false, releasedInRegion: true }),
    makeSkill({ id: 500202, strengthStatus: 2, priority: 2, isDefault: false, releasedInRegion: false }),
  ];
  assert.equal(WikiDetailViews.resolveDefaultSkillVersionIndex(secondaryFormSkills), 0);

  const secondaryFormNps = [
    makeNp({ id: 600201, slot: 1, strengthStatus: 1, priority: 1, isDefault: false, releasedInRegion: true }),
    makeNp({ id: 600202, slot: 1, strengthStatus: 2, priority: 2, isDefault: false, releasedInRegion: false }),
    makeNp({ id: 600203, slot: 90, strengthStatus: 1, priority: 1, isDefault: false, releasedInRegion: true }),
  ];
  assert.equal(WikiDetailViews.resolveDefaultNpVersionIndex(secondaryFormNps), 0);

  // 6. Multi-upgrade CN servant (base + upgrade 1 released in CN, upgrade 2 JP-only) picks upgrade 1 (index 1)
  const multiUpgradeCn = [
    makeSkill({ id: 500301, strengthStatus: 1, priority: 1, isDefault: false, releasedInRegion: true }),
    makeSkill({ id: 500302, strengthStatus: 2, priority: 2, isDefault: true, releasedInRegion: true }),
    makeSkill({ id: 500303, strengthStatus: 3, priority: 3, isDefault: false, releasedInRegion: false }),
  ];
  assert.equal(WikiDetailViews.resolveDefaultSkillVersionIndex(multiUpgradeCn), 1);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(multiUpgradeCn, 1, true), false);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(multiUpgradeCn, 2, true), true);

  // 7. SkillRankUp dynamic stage chain does NOT falsely mark stages as unreleased
  const rankUpChain = [
    makeSkill({ id: 500401, strengthStatus: 1, priority: 1, isDefault: true, releasedInRegion: true }),
    makeSkill({ id: 500402, strengthStatus: 1, priority: 1, variantLabel: '阶段 1', releasedInRegion: true }),
    makeSkill({ id: 500403, strengthStatus: 1, priority: 1, variantLabel: '阶段 2', releasedInRegion: true }),
  ];
  assert.equal(WikiDetailViews.resolveDefaultSkillVersionIndex(rankUpChain), 0);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(rankUpChain, 1, false), false);
  assert.equal(WikiDetailViews.isVersionUnreleasedInRegion(rankUpChain, 2, false), false);
});

test('chaldeaDataStore.fetchServantDetail caches separately per region & lang without cross-region staleness', async () => {
  clearChaldeaDetailCaches();
  const prevFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);
    const isJp = url.includes('region=jp');
    const payload = {
      id: 100100,
      name: isJp ? 'アルトリア(JP)' : '阿尔托莉雅(CN)',
      activeSkills: [
        makeSkill({ id: 1, isDefault: !isJp, releasedInRegion: true }),
        makeSkill({ id: 2, strengthStatus: 2, isDefault: isJp, releasedInRegion: isJp }),
      ],
    } as unknown as WikiServantDetail;
    return {
      ok: true,
      json: async () => payload,
    } as Response;
  }) as typeof fetch;

  try {
    const cnFirst = await fetchServantDetail(100100, { region: 'cn', lang: 'zh-CN' });
    const jpFirst = await fetchServantDetail(100100, { region: 'jp', lang: 'zh-CN' });
    const cnCached = await fetchServantDetail(100100, { region: 'cn', lang: 'zh-CN' });
    const jpCached = await fetchServantDetail(100100, { region: 'jp', lang: 'zh-CN' });

    assert.equal(requestedUrls.length, 2);
    assert.match(requestedUrls[0], /\/api\/chaldea\/servant\/100100\?region=cn&lang=zh-CN/);
    assert.match(requestedUrls[1], /\/api\/chaldea\/servant\/100100\?region=jp&lang=zh-CN/);
    assert.equal(cnFirst.activeSkills[0].isDefault, true);
    assert.equal(cnFirst.activeSkills[1].releasedInRegion, false);
    assert.equal(jpFirst.activeSkills[1].isDefault, true);
    assert.equal(jpFirst.activeSkills[1].releasedInRegion, true);
    assert.equal(cnCached, cnFirst);
    assert.equal(jpCached, jpFirst);
  } finally {
    globalThis.fetch = prevFetch;
    clearChaldeaDetailCaches();
  }
});

test('wikiI18n provides all 5 locales for region-release detail labels', () => {
  const bundles = [
    ['zh-CN', wikiZhCN],
    ['zh-TW', wikiZhTW],
    ['en-US', wikiEnUS],
    ['ja-JP', wikiJaJP],
    ['ko-KR', wikiKoKR],
  ] as const;
  for (const [locale, bundle] of bundles) {
    assert.ok(bundle.wiki.detail.currentRegionDefault?.trim(), `${locale} missing currentRegionDefault`);
    assert.ok(bundle.wiki.detail.unreleasedShort?.trim(), `${locale} missing unreleasedShort`);
    assert.ok(
      bundle.wiki.detail.unreleasedInCurrentRegion?.trim(),
      `${locale} missing unreleasedInCurrentRegion`,
    );
  }
});
