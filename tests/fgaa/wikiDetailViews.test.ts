import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  classNameDisplay,
  formatEventDate,
  normalizeCompareName,
  obtainLabelCn,
} from '../../src/fgaa/chaldea/wikiHelpers.ts';
import type {
  SkillEffectRow,
  WikiNpDetail,
  WikiSkillDetail,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';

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

test('P0-8: MetricGridBody renders ALL 2D matrix metrics with labels AND remaining non-matrix varying metrics', () => {
  const row: SkillEffectRow = {
    label: '特殊宝具伤害',
    target: '敌方全体',
    values: ['300%', '400%', '450%', '475%', '500%'],
    isOc: false,
    metrics: [
      {
        key: 'Value',
        label: '宝具倍率',
        unit: '%',
        divisor: 10,
        isOc: false,
        varies: true,
        values: ['300%', '400%', '450%', '475%', '500%'],
        matrixValues: [
          ['300%', '350%', '400%', '450%', '500%'],
          ['400%', '450%', '500%', '550%', '600%'],
          ['450%', '500%', '550%', '600%', '650%'],
          ['475%', '525%', '575%', '625%', '675%'],
          ['500%', '550%', '600%', '650%', '700%'],
        ],
      },
      {
        key: 'Correction',
        label: '特攻补正',
        unit: '%',
        divisor: 10,
        isOc: false,
        varies: true,
        values: ['150%', '162.5%', '175%', '187.5%', '200%'],
        matrixValues: [
          ['150%', '160%', '170%', '180%', '190%'],
          ['155%', '165%', '175%', '185%', '195%'],
        ],
      },
      {
        key: 'Rate',
        label: '概率',
        unit: '%',
        divisor: 10,
        isOc: true,
        varies: true,
        values: ['60%', '70%', '80%', '90%', '100%'],
      },
      {
        key: 'Value2',
        label: '固定附加',
        unit: '',
        divisor: 1,
        isOc: false,
        varies: false,
        values: ['500'],
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.EffectValueTable, { effects: [row], mode: 'np' }),
  );

  // Header must show 等级+OC badge because matrix metric spans both Lv and OC
  assert.match(html, /等级\+OC/);
  // Both matrix metrics render with their labels and cells
  assert.match(html, /宝具倍率/);
  assert.match(html, /700%/);
  assert.match(html, /特攻补正/);
  assert.match(html, /195%/);
  // Sibling non-matrix varying metric (Rate) is NOT dropped
  assert.match(html, /概率/);
  assert.match(html, /60%/);
  assert.match(html, /100%/);
  // Non-varying supplementary metric (Value2) is NOT silently dropped
  assert.match(html, /固定附加 500/);
  // Mobile horizontal scroll wrapper present
  assert.match(html, /overflow-x-auto/);
});

test('P0-8: getFixedSupplementaryMetrics keeps unfolded non-varying metrics and skips folded ones', () => {
  const row: SkillEffectRow = {
    label: '攻击力提升',
    target: '自身',
    values: ['20%'],
    isOc: false,
    duration: '3回合',
    rate: '80%',
    metrics: [
      { key: 'Value', label: '倍率', unit: '%', divisor: 10, isOc: false, varies: false, values: ['20%'] },
      { key: 'Turn', label: '回合', unit: '回合', divisor: 1, isOc: false, varies: false, values: ['3回合'] },
      { key: 'Rate', label: '概率', unit: '%', divisor: 10, isOc: false, varies: true, values: ['60%', '70%', '80%'] },
      { key: 'Correction', label: '补正', unit: '%', divisor: 10, isOc: false, varies: false, values: ['150%'] },
    ],
  };

  const varying = [
    { key: 'Rate', label: '概率', isOc: false, values: ['60%', '70%', '80%'] },
  ];
  const supp = WikiDetailViews.getFixedSupplementaryMetrics(row, varying);
  // Value (non-varying alongside varying Rate) and Correction must be kept; Turn is folded into duration.
  assert.deepEqual(supp, [
    { key: 'Value', label: '倍率', value: '20%' },
    { key: 'Correction', label: '补正', value: '150%' },
  ]);
});

test('P0-9: TriggerEffectCard uses 2x5 skill grid for 10-level NP subskill, renders skillName/levels/fixed value, handles non-contiguous IDs and empty subEffects', () => {
  const tenLvSub: SkillEffectRow = {
    label: '攻击力提升',
    target: '己方全体',
    values: ['10%', '11%', '12%', '13%', '14%', '15%', '16%', '17%', '18%', '20%'],
    isOc: false,
  };
  assert.equal(WikiDetailViews.resolveTriggerSubEffectsMode([tenLvSub], 'np'), 'skill');

  const fiveLvNpSub: SkillEffectRow = {
    label: '防御力下降',
    target: '敌方全体',
    values: ['10%', '15%', '20%', '25%', '30%'],
    isOc: false,
  };
  assert.equal(WikiDetailViews.resolveTriggerSubEffectsMode([fiveLvNpSub], 'np'), 'np');

  const trigRow: SkillEffectRow = {
    label: '回合结束时发动',
    target: '自身',
    values: ['3次'],
    isOc: false,
    trigger: {
      timing: '回合结束时触发',
      skillId: 990001,
      skillIds: [990001, 990055, 990102],
      skillName: '星辰残响',
      levels: [1, 2, 3, 4, 5],
      state: 'resolved',
    },
    subEffects: [tenLvSub],
  };

  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.TriggerEffectCard, { row: trigRow, mode: 'np', depth: 0 }),
  );
  // 10-level subskill uses Lv.1..Lv.10 two-band skill headers, NOT 1宝..5宝 #6..#10
  assert.match(html, /Lv\.1/);
  assert.match(html, /Lv\.10/);
  assert.doesNotMatch(html, /#10/);
  // Resolved skillName, levels mapping, fixed value rendered
  assert.match(html, /星辰残响/);
  assert.match(html, /1~5宝 → 子Lv\.1~5/);
  assert.match(html, /3次/);
  // Internal skillIds must NOT leak into player-facing trigger badges
  assert.doesNotMatch(html, /#990001/);
  assert.doesNotMatch(html, /#990055/);
  assert.doesNotMatch(html, /#990102/);

  // Non-contiguous formatting checks
  assert.deepEqual(
    WikiDetailViews.formatTriggerSkillIds({ timing: '', skillId: 10, skillIds: [10, 11, 12], state: 'resolved' }),
    { text: '#10..12' },
  );
  assert.deepEqual(
    WikiDetailViews.formatTriggerSkillIds({ timing: '', skillId: 10, skillIds: [10, 20, 30, 40], state: 'resolved' }),
    { text: '#10 等 4 个', title: '#10, #20, #30, #40' },
  );
  assert.equal(WikiDetailViews.formatTriggerLevels([1, 1, 1, 1, 1], 'np'), '子技能 Lv.1');
  assert.equal(WikiDetailViews.formatTriggerLevels([1, 3, 5, 7, 10], 'np'), '1~5宝 → 子Lv.1/3/5/7/10');

  // When subEffects is empty, badge must NOT render an interactive <button>
  const emptyTrigRow: SkillEffectRow = {
    label: '触发状态',
    target: '自身',
    values: ['生效'],
    isOc: false,
    trigger: { timing: '攻击前触发', skillId: 12345, state: 'missing' },
    subEffects: [],
  };
  const emptyHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.TriggerEffectCard, { row: emptyTrigRow, mode: 'skill', depth: 0 }),
  );
  assert.doesNotMatch(emptyHtml, /<button/);
  assert.match(emptyHtml, /缺少子技能数据/);
});

test('Section 3 Mobile: 6~9 level alignment padding, >10 level dynamic chunking, single non-Value metric labels, and break-words instead of truncate', () => {
  // 7-level skill: 2 bands of 5 cols (band 2 padded with 3 empty cells)
  const bands7 = WikiDetailViews.buildLevelBands(7);
  assert.deepEqual(bands7, [
    { start: 0, end: 5, cols: 5 },
    { start: 5, end: 7, cols: 5 },
  ]);

  // 12-level skill: 3 bands of 5 cols (not truncated at 10!)
  const bands12 = WikiDetailViews.buildLevelBands(12);
  assert.deepEqual(bands12, [
    { start: 0, end: 5, cols: 5 },
    { start: 5, end: 10, cols: 5 },
    { start: 10, end: 12, cols: 5 },
  ]);

  const html12 = renderToStaticMarkup(
    React.createElement(WikiDetailViews.MetricGridBody, {
      mode: 'skill',
      metrics: [
        {
          key: 'Turn',
          label: '回合',
          isOc: false,
          values: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'],
        },
      ],
    }),
  );
  assert.match(html12, /Lv\.11/);
  assert.match(html12, /Lv\.12/);
  // Single non-Value varying metric (Turn) MUST show metric label
  assert.equal(WikiDetailViews.shouldShowMetricLabels([{ key: 'Turn' }]), true);
  assert.equal(WikiDetailViews.shouldShowMetricLabels([{ key: 'Count' }]), true);
  assert.equal(WikiDetailViews.shouldShowMetricLabels([{ key: 'Correction' }]), true);
  assert.equal(WikiDetailViews.shouldShowMetricLabels([{ key: 'Value2' }]), true);
  assert.equal(WikiDetailViews.shouldShowMetricLabels([{ key: 'BattlePointValue' }]), true);
  assert.equal(WikiDetailViews.shouldShowMetricLabels([{ key: 'Value' }]), false);
  assert.match(html12, />回合</);
  // Padding cells keep 5-column grid aligned
  assert.match(html12, /aria-hidden="true"/);

  // Long effect label uses break-words (never hard truncate)
  const longLabelRow: SkillEffectRow = {
    label: '对〔人科〕且〔混沌〕特攻威力大幅度提升并附加灼伤状态',
    target: '己方单体（含后排）',
    values: ['50%'],
    isOc: false,
    unresolvedNotes: ['unknownFunc:customMystery'],
  };
  const labelHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.EffectValueTable, { effects: [longLabelRow], mode: 'skill' }),
  );
  assert.match(labelHtml, /break-words/);
  assert.doesNotMatch(labelHtml, /class="[^"]*truncate[^"]*">对〔人科〕/);
  // P1-6: TargetBadge preserves （含后排） for non-全体 targets
  assert.match(labelHtml, /己方单体（含后排）/);
  // P1-7: unresolvedNotes visibly displayed
  assert.match(labelHtml, /未完全解析/);
  assert.match(labelHtml, /unknownFunc:customMystery/);
});

test('P1-6 & Section 4-4: GroupedActiveSkillCard mixed variantLabel+strengthening, skillAdd condQuestName, NoblePhantasmCard originalName, TargetBadge, formatEventDate', () => {
  const makeSkill = (overrides: Partial<WikiSkillDetail>): WikiSkillDetail => ({
    id: 1,
    slot: 1,
    strengthStatus: 1,
    priority: 1,
    name: '技能A',
    originalName: 'スキルA',
    icon: null,
    coolDown: [7, 6, 5],
    detail: '效果说明',
    effects: [],
    ...overrides,
  });

  // Mixed slot: 2 unlabeled strengthening versions + 1 labeled variant
  const mixed = [
    makeSkill({ id: 101, strengthStatus: 1 }),
    makeSkill({ id: 102, strengthStatus: 2 }),
    makeSkill({ id: 103, strengthStatus: 2, variantLabel: '灵衣形态' }),
  ];
  assert.equal(WikiDetailViews.resolveSkillVersionLabel(mixed, 0), '强化前');
  assert.equal(WikiDetailViews.resolveSkillVersionLabel(mixed, 1), '强化后');
  assert.equal(WikiDetailViews.resolveSkillVersionLabel(mixed, 2), '灵衣形态');

  // skillAdd switcher shows condQuestName instead of raw #condQuestId
  const skillWithAdd = makeSkill({
    id: 201,
    nameVariants: [
      {
        name: '觉醒之翼',
        originalName: '覚醒の翼',
        condQuestId: 9400001,
        condQuestName: '幕间物语：羽翼的证明',
        condSummary: '通关幕间物语',
      },
    ],
  });
  const cardHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.GroupedActiveSkillCard, { slot: 1, versions: [skillWithAdd] }),
  );
  assert.match(cardHtml, /幕间物语：羽翼的证明/);
  assert.doesNotMatch(cardHtml, /#9400001/);
  assert.match(cardHtml, /スキルA/);

  // NoblePhantasmCard renders originalName subtitle
  const np: WikiNpDetail = {
    id: 500,
    slot: 1,
    strengthStatus: 1,
    priority: 1,
    card: 2,
    rank: 'A++',
    npTypeLabel: '对城宝具',
    npCategory: 'aoe',
    name: '誓约胜利之剑',
    originalName: '約束された勝利の剣',
    ruby: 'エクスカリバー',
    detail: '对敌方全体发动强力攻击',
    npHits: 1,
    effects: [],
  };
  const npHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, { versions: [np] }),
  );
  assert.match(npHtml, /約束された勝利の剣/);

  // TargetBadge preserves （含后排） for non-全体 targets
  const tbHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.TargetBadge, { target: '敌方单体（含后排）' }),
  );
  assert.match(tbHtml, /敌方单体（含后排）/);

  // splitConditionTokens separates pre and active tokens
  assert.deepEqual(WikiDetailViews.splitConditionTokens('仅〔龙〕 · 夜间场地时生效 · HP越低越高'), {
    pre: ['仅〔龙〕'],
    active: ['夜间场地时生效', 'HP越低越高'],
  });

  // formatEventDate uses JST (+9), avoiding UTC off-by-one shift
  // 2025-01-01 00:00:00 JST === 2024-12-31 15:00:00 UTC === 1735657200
  assert.equal(formatEventDate(1735657200), '2025-01-01');
});

test('P0-7: CE MLB grouping uses isMlb / condLimitCount >= 4 (never idx > 0) and renders regular vs MLB groups', () => {
  const makeCeSkill = (overrides: Partial<WikiSkillDetail>): WikiSkillDetail => ({
    id: 990055,
    slot: 1,
    strengthStatus: 0,
    priority: 1,
    name: '虚数魔术',
    originalName: '虚数魔術',
    icon: null,
    coolDown: [],
    detail: '自身NP以60%状态开始战斗',
    effects: [],
    ...overrides,
  });

  // Simulates No.28 Imaginary Element / event CE with 2 non-MLB skills (condLimitCount=0) and 2 MLB skills (condLimitCount=4)
  const ceSkills: WikiSkillDetail[] = [
    makeCeSkill({ id: 990055, slot: 1, isMlb: false, unlockCondition: { condLimitCount: 0 } }),
    makeCeSkill({
      id: 992412,
      slot: 2,
      isMlb: false,
      name: '活动加成',
      originalName: 'イベントボーナス',
      detail: '活动道具掉落数+1',
      unlockCondition: { condLimitCount: 0 },
    }),
    makeCeSkill({
      id: 990056,
      slot: 1,
      isMlb: true,
      strengthStatus: 99,
      detail: '自身NP以75%状态开始战斗',
      unlockCondition: { condLimitCount: 4, summary: '最大解放' },
    }),
    makeCeSkill({
      id: 992413,
      slot: 2,
      name: '活动加成（满破）',
      originalName: 'イベントボーナス（完凸）',
      detail: '活动道具掉落数+2',
      unlockCondition: { condLimitCount: 4, summary: '最大解放' },
    }),
  ];

  // idx=1 MUST NOT be misclassified as MLB!
  assert.equal(WikiDetailViews.isCeSkillMlb(ceSkills[0]), false);
  assert.equal(WikiDetailViews.isCeSkillMlb(ceSkills[1]), false);
  assert.equal(WikiDetailViews.isCeSkillMlb(ceSkills[2]), true);
  assert.equal(WikiDetailViews.isCeSkillMlb(ceSkills[3]), true);

  const grouped = WikiDetailViews.groupCeSkills(ceSkills);
  assert.equal(grouped.regular.length, 2);
  assert.equal(grouped.mlb.length, 2);

  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.CeSkillSections, {
      skills: ceSkills,
      trFields: {
        'ce:skill:992412:detail': 'AI译文：活动掉落+1',
      },
      untranslatedFields: ['ce:skill:992412:detail'],
    }),
  );
  assert.match(html, /常规效果（含活动加成 · 2 项）/);
  assert.match(html, /最大解放（满破 · 2 项）/);
  assert.match(html, /イベントボーナス/);
  assert.match(html, /AI译文：活动掉落\+1/);
});

test('P1-1: NoblePhantasmCard renders unlockCondition, npDistribution, distinct per-card npGain, overwriteVariants, and AI-translated ruby/unlock', () => {
  const np: WikiNpDetail = {
    id: 7001,
    slot: 1,
    strengthStatus: 2,
    priority: 1,
    card: 1,
    rank: 'A',
    npTypeLabel: '对军宝具',
    npCategory: 'aoe',
    name: '約束された剣',
    originalName: '約束された剣',
    ruby: 'やくそくされたけん',
    rubyUntranslated: true,
    nameUntranslated: true,
    detail: '敵全体に強力な攻撃',
    detailUntranslated: true,
    npHits: 4,
    npDistribution: [10, 20, 30, 40],
    npGain: { arts: 0.72, buster: 0.5, quick: 0.85, extra: 1.0, np: 0.72, defence: 3.0 },
    unlockCondition: {
      condQuestId: 910001,
      summary: '強化クエストクリア',
      summaryUntranslated: true,
    },
    overwriteVariants: [
      {
        label: '第3再临',
        ascensions: [3],
        name: '真・誓约之剑',
        originalName: '真・約束された剣',
        rank: 'EX',
      },
    ],
    scriptNotes: ['根据战意阶段切换宝具'],
    effects: [],
  };

  assert.equal(WikiDetailViews.hasDistinctCardNpGain(np.npGain), true);
  assert.equal(
    WikiDetailViews.hasDistinctCardNpGain({
      arts: 0.86,
      buster: 0.86,
      quick: 0.86,
      extra: 0.86,
      np: 0.86,
      defence: 3.0,
    }),
    false,
  );

  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, {
      versions: [np],
      trFields: {
        'np:7001:name': '誓约之剑',
        'np:7001:ruby': '誓约之剑假名',
        'np:7001:detail': '对敌方全体发动强力攻击',
        'np:7001:unlock': '通关强化关卡',
      },
      untranslatedFields: ['np:7001:name', 'np:7001:ruby', 'np:7001:detail', 'np:7001:unlock'],
    }),
  );

  assert.match(html, /誓约之剑/);
  assert.match(html, /誓约之剑假名/);
  assert.match(html, /解锁要求：通关强化关卡/);
  assert.match(html, /10% \/ 20% \/ 30% \/ 40%/);
  assert.match(html, /A 0\.72%/);
  assert.match(html, /Q 0\.85%/);
  assert.match(html, /再临 \/ 灵衣覆写/);
  assert.match(html, /真・誓约之剑/);
  assert.match(html, /根据战意阶段切换宝具/);
});

test('P1-2 & P1-5: EffectValueTable renders distinct stateModifiers badges, SelectAddInfo option containers, random weights, and scriptNotes', () => {
  const selectAndRandomSkill: WikiSkillDetail = {
    id: 8801,
    slot: 2,
    strengthStatus: 1,
    priority: 1,
    name: '宝具色卡变换',
    originalName: '宝具カード変更',
    icon: null,
    coolDown: [7, 6, 5],
    detail: '选择变更宝具指令卡类型并随机触发追加效果',
    scriptNotes: ['可变更宝具卡色：Arts / Buster / Quick'],
    selectOptions: {
      title: 'カードタイプ選択',
      titleUntranslated: true,
      buttons: [
        { index: 1, name: 'アーツ', originalName: 'アーツ', nameUntranslated: true },
        { index: 2, name: 'バスター', originalName: 'バスター', nameUntranslated: true },
      ],
    },
    effects: [
      {
        label: '宝具卡色变为Arts',
        target: '自身',
        values: ['3回合'],
        isOc: false,
        optionKind: 'select',
        optionGroup: 1,
        stateModifiers: ['不可解除', '最大叠层3层', '自身在场时'],
      },
      {
        label: '宝具卡色变为Buster',
        target: '自身',
        values: ['3回合'],
        isOc: false,
        optionKind: 'select',
        optionGroup: 2,
        stateModifiers: ['强制赋予'],
      },
      {
        label: '攻击力提升',
        target: '己方全体',
        values: ['30%'],
        isOc: false,
        optionKind: 'random',
        optionGroup: 1,
        optionLabel: '大成功',
        randomWeight: 70,
        stateModifiers: ['强制解除'],
      },
      {
        label: 'NP增加',
        target: '自身',
        values: ['20%'],
        isOc: false,
        optionKind: 'random',
        optionGroup: 2,
        optionLabel: '小成功',
        randomWeight: 30,
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.GroupedActiveSkillCard, {
      slot: 2,
      versions: [selectAndRandomSkill],
      trFields: {
        'skill:8801:select:title': '选择指令卡类型',
        'skill:8801:select:btn:1': '蓝卡 Arts',
        'skill:8801:select:btn:2': '红卡 Buster',
      },
    }),
  );

  // P1-2 state modifier badges
  assert.match(html, /不可解除/);
  assert.match(html, /最大叠层3层/);
  assert.match(html, /自身在场时/);
  assert.match(html, /强制赋予/);
  assert.match(html, /强制解除/);
  assert.match(WikiDetailViews.stateModifierPillClass('联动时不可解除'), /text-red-/);
  assert.match(WikiDetailViews.stateModifierPillClass('自身在场期间'), /text-emerald-/);
  assert.match(WikiDetailViews.stateModifierPillClass('入队即生效'), /text-emerald-/);
  // P1-5 select & random containers + translated SelectAddInfo button names + scriptNotes
  assert.match(html, /可选效果：选择指令卡类型/);
  assert.match(html, /蓝卡 Arts/);
  assert.match(html, /红卡 Buster/);
  assert.match(html, /随机发动以下效果之一/);
  assert.match(html, /70%/);
  assert.match(html, /30%/);
  assert.match(html, /可变更宝具卡色/);
});

test('Section 4-1: resolveServantDisplayName prevents untranslated combatForm.displayName from overriding AI-translated svt:name', () => {
  // Multi-form servant where combatForm.displayName equals raw JP data.name
  const resSame = WikiDetailViews.resolveServantDisplayName(
    { name: 'メデューサ', untranslatedFields: ['svt:name'] },
    { id: 'form-1', displayName: 'メデューサ' },
    { 'svt:name': '美杜莎' },
  );
  assert.equal(resSame, '美杜莎');

  // When form-specific AI translation exists, it is preferred for that form
  const resFormTr = WikiDetailViews.resolveServantDisplayName(
    { name: 'メデューサ', untranslatedFields: ['svt:name', 'form:form-2:displayName'] },
    { id: 'form-2', displayName: '剣メデューサ' },
    { 'svt:name': '美杜莎', 'form:form-2:displayName': '剑美杜莎' },
  );
  assert.equal(resFormTr, '剑美杜莎');

  // Pure-kanji JP servant name marked via untranslatedFields uses AI translation
  const resKanji = WikiDetailViews.resolveServantDisplayName(
    { name: '結界作成', untranslatedFields: ['svt:name'] },
    null,
    { 'svt:name': '阵地建造' },
  );
  assert.equal(resKanji, '阵地建造');

  // >=4-version skill with pure-kanji JP name uses AI translation on version switcher button
  const makeVer = (id: number, name: string, nameUntranslated?: boolean): WikiSkillDetail => ({
    id,
    slot: 1,
    strengthStatus: 1,
    priority: 1,
    name,
    originalName: name,
    nameUntranslated,
    icon: null,
    coolDown: [7, 6, 5],
    detail: '',
    effects: [],
  });
  const fourVers = [
    makeVer(10, '魔力放出', true),
    makeVer(11, '結界作成', false),
    makeVer(12, '直感'),
    makeVer(13, 'カリスマ'),
  ];
  assert.equal(
    WikiDetailViews.resolveSkillVersionLabel(
      fourVers,
      0,
      { 'skill:10:name': '魔力放出（AI）', 'skill:11:name': '阵地建造（AI）' },
      ['skill:11:name'],
    ),
    '魔力放出（AI）',
  );
  assert.equal(
    WikiDetailViews.resolveSkillVersionLabel(
      fourVers,
      1,
      { 'skill:10:name': '魔力放出（AI）', 'skill:11:name': '阵地建造（AI）' },
      ['skill:11:name'],
    ),
    '阵地建造（AI）',
  );
});

test('Round-3 P1: MetricGridBody renders OC headers in skill mode and splits mixed OC + 10-level Lv metrics cleanly', () => {
  // Pure OC metric inside a skill (e.g. counter NP sub-effect rendered with mode="skill")
  const ocOnlyHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.MetricGridBody, {
      mode: 'skill',
      metrics: [
        {
          key: 'Value',
          label: '特攻倍率',
          isOc: true,
          values: ['150%', '162.5%', '175%', '187.5%', '200%'],
        },
      ],
    }),
  );
  assert.match(ocOnlyHtml, />OC100%</);
  assert.match(ocOnlyHtml, />OC500%</);
  assert.doesNotMatch(ocOnlyHtml, /Lv\.1/);

  // Mixed 10-level Lv metric + 5-step OC metric in mode="skill"
  const mixedRow: SkillEffectRow = {
    label: '反击宝具攻击',
    target: '敌方单体',
    values: ['300%', '320%', '340%', '360%', '380%', '400%', '420%', '440%', '460%', '500%'],
    isOc: false,
    metrics: [
      {
        key: 'Value',
        label: '倍率',
        unit: '%',
        divisor: 10,
        isOc: false,
        varies: true,
        values: ['300%', '320%', '340%', '360%', '380%', '400%', '420%', '440%', '460%', '500%'],
      },
      {
        key: 'Correction',
        label: '特攻',
        unit: '%',
        divisor: 10,
        isOc: true,
        varies: true,
        values: ['150%', '162.5%', '175%', '187.5%', '200%'],
      },
    ],
  };
  const mixedHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.EffectValueTable, { effects: [mixedRow], mode: 'skill' }),
  );
  assert.match(mixedHtml, /等级\+OC/);
  assert.match(mixedHtml, />OC</);
  assert.match(mixedHtml, />100%</);
  assert.match(mixedHtml, />500%</);
  assert.match(mixedHtml, />等级</);
  assert.match(mixedHtml, /Lv\.1/);
  assert.match(mixedHtml, /Lv\.10/);
});

test('Round-3 P1: EffectValueTable merges non-contiguous random/select option rows so counts and totalWeight stay accurate', () => {
  const interleavedEffects: SkillEffectRow[] = [
    {
      label: '攻击力提升',
      target: '自身',
      values: ['30%'],
      isOc: false,
      optionKind: 'random',
      optionGroup: 1,
      optionLabel: '结果A',
      randomWeight: 50,
    },
    {
      label: '暴击星获得',
      target: '自身',
      values: ['10'],
      isOc: false,
    },
    {
      label: '防御力提升',
      target: '自身',
      values: ['30%'],
      isOc: false,
      optionKind: 'random',
      optionGroup: 2,
      optionLabel: '结果B',
      randomWeight: 50,
    },
    {
      label: '宝具卡色变为Arts',
      target: '自身',
      values: ['3回合'],
      isOc: false,
      optionKind: 'select',
      optionGroup: 1,
    },
    {
      label: 'NP增加',
      target: '自身',
      values: ['20%'],
      isOc: false,
    },
    {
      label: '宝具卡色变为Buster',
      target: '自身',
      values: ['3回合'],
      isOc: false,
      optionKind: 'select',
      optionGroup: 2,
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(WikiDetailViews.EffectValueTable, {
      effects: interleavedEffects,
      mode: 'skill',
    }),
  );

  // Only ONE random container and ONE select container, each with 共 2 项
  assert.equal((html.match(/随机发动以下效果之一/g) ?? []).length, 1);
  assert.equal((html.match(/选择以下效果之一发动/g) ?? []).length, 1);
  assert.equal((html.match(/共 2 项/g) ?? []).length, 2);
  // Random weights sum to 100 -> both render 50%, NOT 100%（权重 50）
  assert.equal((html.match(/>50%</g) ?? []).length, 2);
  assert.doesNotMatch(html, /100%（权重 50）/);
  // Interleaved common rows are still preserved
  assert.match(html, /暴击星获得/);
  assert.match(html, /NP增加/);
});

test('UI polish: deduplicates supplementary metrics, dispel pills, trigger timing, CE MLB badges, NP gain, and normalizes class/obtain labels', () => {
  // 1. Supplementary metrics matching main value or duration are omitted, while FollowerValue is kept
  const deathRow: SkillEffectRow = {
    label: '即死',
    target: '敌方全体',
    values: ['60%'],
    isOc: false,
    metrics: [
      { key: 'Rate', label: '即死率', unit: '%', divisor: 10, isOc: false, varies: false, values: ['60%'] },
    ],
  };
  assert.deepEqual(WikiDetailViews.getFixedSupplementaryMetrics(deathRow, []), []);

  const append5Row: SkillEffectRow = {
    label: '技能使用后再装填',
    target: '自身',
    values: ['1次', '1次', '1次', '1次', '1次', '2次', '2次', '2次', '2次', '3次'],
    isOc: false,
    duration: '冷却-1回合',
    metrics: [
      { key: 'Value', label: '数值', unit: '', divisor: 1, isOc: false, varies: false, values: ['冷却-1回合'] },
      { key: 'Count', label: '生效次数', unit: '次', divisor: 1, isOc: false, varies: true, values: ['1次', '2次'] },
    ],
  };
  assert.deepEqual(
    WikiDetailViews.getFixedSupplementaryMetrics(append5Row, [
      { key: 'Count', label: '生效次数', isOc: false, values: ['1次', '2次'] },
    ]),
    [],
  );

  const teatimeRow: SkillEffectRow = {
    label: '牵绊点数提升',
    target: '自身',
    values: ['5%'],
    isOc: false,
    metrics: [
      { key: 'FollowerValue', label: '助战时', unit: '%', divisor: 10, isOc: false, varies: false, values: ['5%'] },
    ],
  };
  assert.equal(WikiDetailViews.getFixedSupplementaryMetrics(teatimeRow, []).length, 1);

  // 2. Redundant dispel pre-conditions omitted only when already stated in label
  assert.deepEqual(
    WikiDetailViews.filterRedundantPreConditions(['解除对象〔攻击强化〕'], '攻击强化解除'),
    [],
  );
  assert.deepEqual(
    WikiDetailViews.filterRedundantPreConditions(['解除对象〔弱化效果〕'], '弱化状态解除'),
    [],
  );
  assert.deepEqual(
    WikiDetailViews.filterRedundantPreConditions(['解除对象〔防御强化〕'], '强化解除'),
    ['解除对象〔防御强化〕'],
  );

  // 3. TriggerEffectCard omits duplicate timing text when row.label === trigger.timing
  const dupTimingRow: SkillEffectRow = {
    label: '选卡确认时触发',
    target: '自身',
    values: ['触发'],
    isOc: false,
    trigger: { timing: '选卡确认时触发', state: 'resolved' },
    subEffects: [
      { label: '御主好感度增加', target: '自身', values: ['+3'], isOc: false },
    ],
  };
  const trigHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.TriggerEffectCard, { row: dupTimingRow, mode: 'skill', depth: 0 }),
  );
  assert.equal((trigHtml.match(/选卡确认时触发/g) ?? []).length, 1);

  // 4. CE MLB card does not repeat 最大解放（满破） twice or repeat CE name
  const ceHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.CeSkillSections, {
      ceName: '黎明',
      ceNameJp: '黎明',
      skills: [
        {
          id: 9991,
          slot: 1,
          strengthStatus: 99,
          priority: 1,
          name: '黎明',
          originalName: '黎明',
          icon: null,
          coolDown: [],
          detail: 'NP 60%',
          isMlb: true,
          unlockCondition: { condLimitCount: 4, summary: '最大解放（满破）' },
          effects: [],
        },
      ],
    }),
  );
  assert.equal((ceHtml.match(/最大解放（满破）/g) ?? []).length, 1);
  assert.doesNotMatch(ceHtml, />黎明</);

  // 5. NoblePhantasmCard hides NP gain line when identical to Hero stats
  const npSameGain: WikiNpDetail = {
    id: 7002,
    slot: 1,
    strengthStatus: 1,
    priority: 1,
    card: 1,
    rank: 'EX',
    npTypeLabel: '对人宝具',
    npCategory: 'aoe',
    name: '测试宝具',
    originalName: 'テスト宝具',
    ruby: '',
    detail: '对敌方全体攻击',
    npHits: 3,
    npGain: { arts: 0.5, buster: 0.5, quick: 0.5, extra: 0.5, np: 0.5, defence: 3.0 },
    effects: [],
  };
  const npHiddenHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.NoblePhantasmCard, {
      versions: [npSameGain],
      baseNpGainAtk: 0.5,
      baseNpGainDef: 3.0,
    }),
  );
  assert.doesNotMatch(npHiddenHtml, /NP 获取率：/);

  // 6. Helper labels & normalization
  assert.equal(classNameDisplay('ビースト'), 'Beast');
  assert.equal(obtainLabelCn('campaign'), '活动纪念');
  assert.equal(obtainLabelCn('bond'), '羁绊礼装');
  assert.equal(normalizeCompareName('II EX'), normalizeCompareName('ＩＩ EX'));
});

test('10-item Wiki fixes: omit sequential skill trigger level pill & wrap long condition/modifier pills cleanly on mobile', () => {
  // Item #2: sequential 1..10 skill trigger mapping is redundant and returns null, while 1..5 NP mapping stays
  assert.equal(WikiDetailViews.formatTriggerLevels([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'skill'), null);
  assert.equal(WikiDetailViews.formatTriggerLevels([1, 2, 3, 4, 5], 'np'), '1~5宝 → 子Lv.1~5');

  const trigSeqRow: SkillEffectRow = {
    label: '攻击时追加效果',
    target: '自身',
    values: ['生效'],
    isOc: false,
    trigger: {
      timing: '攻击时触发',
      skillId: 991000,
      levels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      state: 'resolved',
    },
    subEffects: [
      { label: 'NP增加', target: '自身', values: ['10%'], isOc: false },
    ],
  };
  const trigHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.TriggerEffectCard, { row: trigSeqRow, mode: 'skill', depth: 0 }),
  );
  assert.doesNotMatch(trigHtml, /随等级/);
  assert.doesNotMatch(trigHtml, /子Lv\.1~10/);

  // Long condition & stateModifier pills must wrap with max-w-full + break-words instead of shrink-0 overflow
  const longCondRow: SkillEffectRow = {
    label: '攻击力提升',
    target: '己方全体',
    values: ['20%'],
    isOc: false,
    condition: '仅〔Alterego/Foreigner/Pretender/Beast/UnBeast/奥尔加玛丽〕 · 持有〔神性/王/天地从者〕时生效',
    rate: '赋予率100%',
    stateModifiers: ['不可解除（强化）'],
  };
  const longHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.EffectValueTable, { effects: [longCondRow], mode: 'skill' }),
  );
  assert.match(longHtml, /max-w-full whitespace-normal break-words/);
  assert.match(longHtml, /赋予率100%/);
  assert.equal(WikiDetailViews.stateModifierPillClass('不可解除').includes('max-w-full'), true);
  assert.equal(WikiDetailViews.stateModifierPillClass('不可解除').includes('shrink-0'), false);

  // Duration pill position must be unified inline right after label (before rate) on fixed rows too
  const fixedSealRow: SkillEffectRow = {
    label: '技能封印',
    target: '敌方全体',
    values: ['1回合'],
    isOc: false,
    rate: '赋予率100%',
  };
  const sealHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViews.EffectValueTable, { effects: [fixedSealRow], mode: 'skill' }),
  );
  const labelPos = sealHtml.indexOf('技能封印');
  const durPos = sealHtml.indexOf('1回合');
  const ratePos = sealHtml.indexOf('赋予率100%');
  assert.ok(labelPos >= 0 && durPos > labelPos && ratePos > durPos, '1回合 must sit inline between label and 赋予率100%');
});
