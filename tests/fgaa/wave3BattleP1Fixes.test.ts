import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { createServer, type ViteDevServer } from 'vite';
import type { TFunction } from 'i18next';
import { emptyFormation } from '../../src/fgaa/formation';
import { priorityRows } from '../../src/fgaa/cardPolicy';
import { decodeSpam } from '../../src/fgaa/spamPolicy';
import type { CatalogEntry } from '../../src/fgaa/chaldeaCatalog';
import type { CardPickSelection, ConditionExpr } from '../../src/fgaa/conditionalBattle';
import { partyEditorZhCN } from '../../src/fgaa/locales/zh-CN/partyEditor';
import { partyEditorZhTW } from '../../src/fgaa/locales/zh-TW/partyEditor';
import { partyEditorEnUS } from '../../src/fgaa/locales/en-US/partyEditor';
import { partyEditorJaJP } from '../../src/fgaa/locales/ja-JP/partyEditor';
import { partyEditorKoKR } from '../../src/fgaa/locales/ko-KR/partyEditor';
import { conditionalBattleZhCN } from '../../src/fgaa/locales/zh-CN/conditionalBattle';
import { conditionalBattleZhTW } from '../../src/fgaa/locales/zh-TW/conditionalBattle';
import { conditionalBattleEnUS } from '../../src/fgaa/locales/en-US/conditionalBattle';
import { conditionalBattleJaJP } from '../../src/fgaa/locales/ja-JP/conditionalBattle';
import { conditionalBattleKoKR } from '../../src/fgaa/locales/ko-KR/conditionalBattle';
import { coreUiZhCN } from '../../src/fgaa/locales/zh-CN/coreUi';
import { coreUiZhTW } from '../../src/fgaa/locales/zh-TW/coreUi';
import { coreUiEnUS } from '../../src/fgaa/locales/en-US/coreUi';
import { coreUiJaJP } from '../../src/fgaa/locales/ja-JP/coreUi';
import { coreUiKoKR } from '../../src/fgaa/locales/ko-KR/coreUi';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let cardSettingsMod: typeof import('../../src/fgaa/CardSettings.tsx');
let prioritySortMod: typeof import('../../src/fgaa/PrioritySort.tsx');
let spamSettingsMod: typeof import('../../src/fgaa/SpamSettings.tsx');
let supportSettingsMod: typeof import('../../src/fgaa/SupportSettings.tsx');
let supportBrowserMod: typeof import('../../src/fgaa/SupportImageBrowser.tsx');
let supportImportMod: typeof import('../../src/fgaa/SupportImageImport.tsx');
let cardPickPanelMod: typeof import('../../src/fgaa/CardPickEditorPanel.tsx');
let conditionBuilderMod: typeof import('../../src/fgaa/ConditionExprBuilder.tsx');

let zhT: TFunction<'fgaa'>;

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: mxuI18n.default }, node),
  );
}

before(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { innerWidth: 1280 },
  });
  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave3-battle-p1-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    appType: 'custom',
  });
  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  for (const lang of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const) {
    await fgaaI18n.ensureFgaaLocaleLoaded(lang);
  }
  await mxuI18n.setLanguage('zh-CN');
  zhT = mxuI18n.default.getFixedT('zh-CN', 'fgaa') as TFunction<'fgaa'>;

  cardSettingsMod = await server.ssrLoadModule('/src/fgaa/CardSettings.tsx');
  prioritySortMod = await server.ssrLoadModule('/src/fgaa/PrioritySort.tsx');
  spamSettingsMod = await server.ssrLoadModule('/src/fgaa/SpamSettings.tsx');
  supportSettingsMod = await server.ssrLoadModule('/src/fgaa/SupportSettings.tsx');
  supportBrowserMod = await server.ssrLoadModule('/src/fgaa/SupportImageBrowser.tsx');
  supportImportMod = await server.ssrLoadModule('/src/fgaa/SupportImageImport.tsx');
  cardPickPanelMod = await server.ssrLoadModule('/src/fgaa/CardPickEditorPanel.tsx');
  conditionBuilderMod = await server.ssrLoadModule('/src/fgaa/ConditionExprBuilder.tsx');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// B-P1-1: FgoBattleStageEditor Deduplication & Attack Primary Path Focus
// ============================================================================

test('B-P1-1: FgoBattleStageEditor removes duplicate buttons, hides converge when <2 branches, and folds auto-max-damage & grand score into attack advanced panel', () => {
  const src = readFileSync(resolve(fgaaDir, 'FgoBattleStageEditor.tsx'), 'utf8');

  // 1. Top HUD keeps vertical Laplace switch, removes duplicate top-bar force grand score toggle
  assert.match(src, /data-testid="stage-switch-to-laplace-btn"/);
  assert.doesNotMatch(src, /data-testid="stage-global-force-grand-toggle"/);

  // 2. Toolbar removes duplicate "战斗模拟" button calling onSwitchView('laplace')
  assert.doesNotMatch(src, /t\('simulation\.title'\)/);
  const laplaceSwitchMatches = src.match(/onSwitchView\('laplace'\)/g) ?? [];
  assert.equal(laplaceSwitchMatches.length, 1, 'onSwitchView("laplace") should appear only once (in top HUD)');

  // 3. "收束分支" dynamically renders ONLY when currentTurnCond && turnBranchEndpoints.length >= 2
  assert.match(
    src,
    /\{currentTurnCond && turnBranchEndpoints\.length >= 2 && \(\s*<button[\s\S]*?data-testid="stage-converge-btn"/,
  );
  assert.doesNotMatch(
    src,
    /data-testid="stage-converge-btn"[\s\S]{0,200}disabled=\{!currentTurnCond \|\| turnBranchEndpoints\.length < 2\}/,
  );

  // 4. Attack page: auto-max-damage & force-grand-score live INSIDE {attackAdvancedOpen && (...)}
  //    and auto-max-damage is downgraded from accent-action to secondary button
  const advOpenIdx = src.indexOf('{attackAdvancedOpen && (');
  const autoMaxBtnIdx = src.indexOf('data-testid="stage-auto-max-damage-btn"');
  const grandToggleIdx = src.indexOf('data-testid="stage-force-grand-score-toggle"');
  assert.ok(advOpenIdx > 0, 'attackAdvancedOpen block should exist');
  assert.ok(autoMaxBtnIdx > advOpenIdx, 'auto-max-damage button must be inside collapsed attackAdvancedOpen block');
  assert.ok(grandToggleIdx > advOpenIdx, 'force-grand-score toggle must be inside collapsed attackAdvancedOpen block');

  const autoMaxBtnSlice = src.slice(autoMaxBtnIdx, autoMaxBtnIdx + 320);
  assert.doesNotMatch(autoMaxBtnSlice, /\baccent-action\b/, 'auto-max-damage must not use accent-action');

  // 5. High-level capabilities preserved
  assert.match(src, /const handleAutoMaxDamageCards =/);
  assert.match(src, /const handleToggleForceGrandScore =/);
});

// ============================================================================
// B-P1-2: CardSettings Presets + Brave Chain Copy + PrioritySort Short Labels
// ============================================================================

test('B-P1-2: CardSettings provides 4 one-click presets, Brave Chain Chinese label, rearrange hint, and PrioritySort renders localized short labels', () => {
  const { CARD_PRIORITY_PRESETS, applyCardPriorityPreset, CardSettings } = cardSettingsMod;
  const { formatPriorityTokenShortLabel } = prioritySortMod;

  // All 4 presets are valid 9-card priority permutations
  assert.deepEqual(
    CARD_PRIORITY_PRESETS.map((p) => p.id),
    ['default', 'buster', 'arts', 'quick'],
  );
  for (const preset of CARD_PRIORITY_PRESETS) {
    const parsed = priorityRows(preset.cards.join(','));
    assert.equal(parsed[0].length, 9);
  }

  // Applying a preset only updates the selected wave
  const multiWave = [
    [...CARD_PRIORITY_PRESETS[0].cards],
    [...CARD_PRIORITY_PRESETS[0].cards],
  ];
  const updated = applyCardPriorityPreset(multiWave, 1, 'arts');
  assert.equal(updated[0][0], 'WB');
  assert.equal(updated[1][0], 'WA');
  assert.equal(updated[1][1], 'A');

  // Short labels resolve in all 5 locales
  const cardTokens = ['WB', 'B', 'RB', 'WA', 'A', 'RA', 'WQ', 'Q', 'RQ'] as const;
  for (const locale of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const) {
    const tLoc = mxuI18n.default.getFixedT(locale, 'fgaa') as TFunction<'fgaa'>;
    for (const token of cardTokens) {
      const label = formatPriorityTokenShortLabel(token, tLoc);
      assert.ok(label.trim().length > 0 && label !== token, `${locale} token ${token} should use readable short label, got "${label}"`);
    }
    assert.equal(formatPriorityTokenShortLabel('1', tLoc), '1');
  }

  // SSR CardSettings check
  const html = renderWithI18n(
    React.createElement(CardSettings, {
      data: { card_priority: 'WB,WA,WQ,B,A,Q,RB,RA,RQ' },
      onChanged: () => {},
    }),
  );
  assert.match(html, /data-testid="card-priority-presets"/);
  assert.match(html, /默认克制/);
  assert.match(html, /红卡优先/);
  assert.match(html, /蓝卡优先/);
  assert.match(html, /绿卡优先/);
  assert.match(html, /同从者三连（Brave Chain）/);
  assert.match(html, /首卡加成与伤害/);
  for (const shortZh of ['克·红', '普·红', '抗·红', '克·蓝', '普·蓝', '抗·蓝', '克·绿', '普·绿', '抗·绿']) {
    assert.match(html, new RegExp(shortZh));
  }
  // Should not render raw bare ">WB<" inside priority token buttons
  assert.doesNotMatch(html, /data-priority-token="WB"[^>]*>WB</);
});

// ============================================================================
// B-P1-3: SpamSettings Hint Bug Fix, Top Presets, Active Slot Badges & Servant Names
// ============================================================================

test('B-P1-3: SpamSettings fixes misattached auto_choose_target hint, moves presets to top, and shows active badges + servant names on slots', () => {
  const { SpamSettings, countEnabledSpamActions, detectUniformSpamPreset } = spamSettingsMod;

  const spamSlots = decodeSpam();
  assert.equal(countEnabledSpamActions(spamSlots[0]), 0);
  assert.equal(detectUniformSpamPreset(spamSlots), 'None');

  spamSlots[0].np.spam = 'Spam';
  spamSlots[0].skills[0].spam = 'Danger';
  assert.equal(countEnabledSpamActions(spamSlots[0]), 2);
  assert.equal(detectUniformSpamPreset(spamSlots), null);

  const formation = emptyFormation();
  formation.slots[0].svtId = 504500;
  const entries: Record<string, CatalogEntry> = {
    'servant:504500': {
      id: 504500,
      name: '阿尔托莉雅·卡斯特',
      originalName: 'アルトリア・キャスター',
      translated: true,
      aliases: [],
      icon: null,
    },
  };

  const html = renderWithI18n(
    React.createElement(SpamSettings, {
      source: JSON.stringify(spamSlots),
      autoChooseTarget: true,
      onTargetChanged: () => {},
      onChanged: () => {},
      formation,
      entries,
    }),
  );

  // 1. auto_choose_target has accurate auto-target hint, NOT spam.hint
  const autoTargetMatch = /data-testid="spam-auto-choose-target"[\s\S]*?<\/label>/.exec(html);
  assert.ok(autoTargetMatch, 'auto_choose_target switch should render');
  assert.match(autoTargetMatch[0], /危险/);
  assert.doesNotMatch(autoTargetMatch[0], /按队伍位置配置/);

  // 2. spam.hint and quick presets are placed at the top BEFORE the 1~6 slot selector
  const presetsIdx = html.indexOf('data-testid="spam-presets-section"');
  const sectionHintIdx = html.indexOf('data-testid="spam-section-hint"');
  const slotsIdx = html.indexOf('data-testid="spam-slots-bar"');
  assert.ok(presetsIdx > 0 && sectionHintIdx > presetsIdx && slotsIdx > presetsIdx);
  assert.match(html.slice(sectionHintIdx, slotsIdx), /按队伍位置配置/);
  assert.match(html, /data-testid="spam-preset-None"/);
  assert.match(html, /data-testid="spam-preset-Spam"/);
  assert.match(html, /data-testid="spam-preset-Danger"/);

  // 3. Slot 1 displays active dot/badge count (2) & servant name; Slot 2 has no active badge
  assert.match(html, /data-testid="spam-slot-active-1"[\s\S]*?>2</);
  assert.doesNotMatch(html, /data-testid="spam-slot-active-2"/);
  assert.match(html, /阿尔托莉雅·卡斯特/);
});

// ============================================================================
// B-P1-4: Legacy FGA Support Image Components Upgrade
// ============================================================================

test('B-P1-4: Legacy support components show positioning notice, S1/S2/S3, class labels, 确认选择, searchable thumbnail grid, and group+name inputs', () => {
  const { SupportSettings } = supportSettingsMod;
  const { SupportImageBrowser, filterSupportImageFiles } = supportBrowserMod;
  const { SupportImageImport, composeSupportImagePath } = supportImportMod;

  // 1. SupportSettings: positioning notice + 10 class buttons with visible Chinese short labels
  const supportHtml = renderWithI18n(
    React.createElement(SupportSettings, {
      data: {
        support_mode: 'Preferred',
        autoskill_support_class: 'Caster',
        support_pref_servant_list: ['castoria'],
        support_skill_max_1: true,
      },
      onChanged: () => {},
    }),
  );
  assert.match(supportHtml, /旧版图片匹配，仅图鉴未覆盖或需好友名截图匹配时使用/);
  for (const [cls, label] of [
    ['All', '全部'],
    ['Saber', '剑'],
    ['Archer', '弓'],
    ['Lancer', '枪'],
    ['Rider', '骑'],
    ['Caster', '术'],
    ['Assassin', '杀'],
    ['Berserker', '狂'],
    ['Extra', '额外'],
    ['Mix', '混合'],
  ] as const) {
    assert.match(
      supportHtml,
      new RegExp(`data-testid="support-class-btn-${cls}"[\\s\\S]*?${label}`),
      `Class button ${cls} should display readable label ${label}`,
    );
  }
  assert.match(supportHtml, /S1:10 \/ S2:× \/ S3:×/);

  // PreferredSupport source uses S1/S2/S3 explicitly
  const supportSrc = readFileSync(resolve(fgaaDir, 'SupportSettings.tsx'), 'utf8');
  assert.match(supportSrc, /supportLegacy\.skillShort/);
  assert.match(supportSrc, /legacy-preferred-positioning-notice/);

  // 2. SupportImagePicker: "确认选择" instead of "应用匹配项" + positioning notice
  assert.equal(zhT('settings.applyReferences'), '确认选择');
  const pickerSrc = readFileSync(resolve(fgaaDir, 'SupportImagePicker.tsx'), 'utf8');
  assert.match(pickerSrc, /support-picker-legacy-notice/);
  assert.match(pickerSrc, /support-picker-confirm-btn/);
  assert.match(pickerSrc, /accent-action/);

  // 3. SupportImageBrowser: searchable thumbnail grid (no unsearchable <select> for saved images)
  const files = ['Castoria/asc1.png', 'Castoria/asc3.png', 'Koyan/default.png'];
  assert.deepEqual(filterSupportImageFiles(files, 'servant', 'koyan', 'zh-CN'), ['Koyan/default.png']);
  assert.deepEqual(filterSupportImageFiles(files, 'servant', 'asc3', 'zh-CN'), ['Castoria/asc3.png']);

  const browserHtml = renderWithI18n(
    React.createElement(SupportImageBrowser, {
      revision: 1,
      initialFiles: files,
    }),
  );
  assert.match(browserHtml, /旧版图片匹配，仅图鉴未覆盖或需好友名截图匹配时使用/);
  assert.match(browserHtml, /data-testid="support-image-browser-search"/);
  assert.match(browserHtml, /data-testid="support-image-browser-grid"/);
  assert.doesNotMatch(browserHtml, /<select\b/, 'SupportImageBrowser should replace native dropdowns with segmented pills + searchable thumbnail grid');
  assert.match(browserHtml, /Castoria/);
  assert.match(browserHtml, /asc1/);

  // 4. SupportImageImport & SupportCaptureNamer: group (optional) + name split, backward-compatible relative path
  assert.equal(composeSupportImagePath('', 'castoria'), 'castoria.png');
  assert.equal(composeSupportImagePath('', 'castoria.png'), 'castoria.png');
  assert.equal(composeSupportImagePath('Castoria', 'asc1'), 'Castoria/asc1.png');
  assert.equal(composeSupportImagePath('Castoria/', '/asc1.png'), 'Castoria/asc1.png');
  assert.equal(composeSupportImagePath('', 'Castoria/asc1'), 'Castoria/asc1.png');
  assert.equal(composeSupportImagePath('', 'Castoria/asc1.png'), 'Castoria/asc1.png');
  assert.equal(composeSupportImagePath('Castoria', '   '), '');

  const importHtml = renderWithI18n(
    React.createElement(SupportImageImport, { onImported: () => {} }),
  );
  assert.match(importHtml, /旧版图片匹配，仅图鉴未覆盖或需好友名截图匹配时使用/);
  assert.match(importHtml, /data-testid="support-import-group-input"/);
  assert.match(importHtml, /data-testid="support-import-name-input"/);
  assert.match(importHtml, /分组（可选）/);

  const namerSrc = readFileSync(resolve(fgaaDir, 'SupportCaptureNamer.tsx'), 'utf8');
  assert.match(namerSrc, /composeSupportImagePath/);
  assert.match(namerSrc, /supportLegacy\.groupLabel/);
  assert.match(namerSrc, /supportLegacy\.itemNameLabel/);
  assert.match(namerSrc, /capture-namer-legacy-notice/);
});

// ============================================================================
// B-P1-5: CardPickEditorPanel Collapse + 3-Color Chain; BranchRouterModal & ConditionExprBuilder
// ============================================================================

test('B-P1-5: CardPickEditorPanel folds advanced filters with active badge, adds explicit 3-color chain buttons, and groups member dropdown', () => {
  const { CardPickEditorPanel, countCardPickAdvancedSettings } = cardPickPanelMod;

  const baseSelection: CardPickSelection = {
    slots: [
      { kind: 'face', member: { kind: 'frontSlot', slot: 1 }, colors: ['buster'] },
      { kind: 'face', colors: ['arts'] },
      { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
    ],
  };
  assert.equal(countCardPickAdvancedSettings(baseSelection), 0);

  const customSelection: CardPickSelection = {
    slots: [
      { kind: 'face', member: { kind: 'frontSlot', slot: 1 }, minCritRate: 80, requireEffective: true },
      { kind: 'face', avoidResist: true },
      { kind: 'np', member: { kind: 'frontSlot', slot: 1 } },
    ],
    chainGoal: 'brave_chain',
    preferences: ['effective', 'crit'],
  };
  // minCritRate(1) + requireEffective(1) + avoidResist(1) + chainGoal(1) + custom preferences(1) = 5
  assert.equal(countCardPickAdvancedSettings(customSelection), 5);

  const formation = emptyFormation();
  formation.slots[0].svtId = 504500;
  const entries: Record<string, CatalogEntry> = {
    'servant:504500': {
      id: 504500,
      name: '阿尔托莉雅·卡斯特',
      originalName: 'アルトリア・キャスター',
      translated: true,
      aliases: [],
      icon: null,
    },
  };

  // Collapsed by default: hides 28-control clutter, shows active badge & explicit 3-color buttons & optgroups
  const collapsedHtml = renderWithI18n(
    React.createElement(CardPickEditorPanel, {
      selection: customSelection,
      onChange: () => {},
      formation,
      entries,
    }),
  );
  assert.match(collapsedHtml, /data-testid="card-pick-color-chain-group"/);
  assert.match(collapsedHtml, /data-testid="card-pick-preset-color-buster"/);
  assert.match(collapsedHtml, /data-testid="card-pick-preset-color-arts"/);
  assert.match(collapsedHtml, /data-testid="card-pick-preset-color-quick"/);
  assert.match(
    collapsedHtml,
    /data-testid="card-pick-advanced-toggle"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-testid="card-pick-advanced-toggle"/,
  );
  assert.match(collapsedHtml, /data-testid="card-pick-advanced-badge"[^>]*>已设 5 项</);
  assert.doesNotMatch(collapsedHtml, /data-testid="card-pick-advanced-panel"/);
  assert.doesNotMatch(collapsedHtml, /type="range"/, 'Crit rate sliders must be inside collapsed advanced section');
  assert.match(collapsedHtml, /<optgroup label="跟随该从者（换人仍追踪）">/);
  assert.match(collapsedHtml, /<optgroup label="固定场上站位（前排 #1~#3）">/);

  // Expanded: all fine-grained controls + tie-break explanation preserved 100%
  const expandedHtml = renderWithI18n(
    React.createElement(CardPickEditorPanel, {
      selection: customSelection,
      onChange: () => {},
      formation,
      entries,
      initialAdvancedOpen: true,
    }),
  );
  assert.match(expandedHtml, /data-testid="card-pick-advanced-panel"/);
  assert.match(expandedHtml, /type="range"/);
  assert.match(expandedHtml, /连携目标/);
  assert.match(expandedHtml, /偏好排序/);
  assert.match(expandedHtml, /按以下数字顺序优先挑牌/);
});

test('B-P1-5: BranchRouterModal auto-selects first condition on desktop, ConditionExprBuilder provides quick templates and <optgroup> member selector', () => {
  const { BranchLogicConditionEditor, buildConditionQuickTemplates } = conditionBuilderMod;

  // 1. BranchRouterModal uses splitPane (desktop + compact landscape) for autoSelectFirst
  const routerSrc = readFileSync(resolve(fgaaDir, 'BranchRouterModal.tsx'), 'utf8');
  assert.match(
    routerSrc,
    /autoSelectFirst=\{splitPane && routeIdx === 0 && activeInspectorRouteId === route\.id\}/,
  );

  // 2. High-frequency quick templates builder
  const templates = buildConditionQuickTemplates(3);
  assert.deepEqual(
    templates.map((tpl) => tpl.id),
    ['main_cards_gte_2', 'main_np_usable', 'current_wave_3', 'enemies_lte_1'],
  );
  assert.equal(templates[0].condition.subject, 'command_cards');
  assert.equal(templates[0].condition.value, 2);
  assert.equal(templates[1].condition.subject, 'np');
  assert.equal(templates[1].condition.attribute, 'memberNpUsable');
  assert.equal(templates[2].condition.subject, 'battle_progress');
  assert.equal(templates[2].condition.value, 3);

  // 3. SSR BranchLogicConditionEditor with autoSelectFirst=true renders quick templates, atom editor, and optgroups
  const condition: ConditionExpr = {
    kind: 'atomic',
    subject: 'command_cards',
    attribute: 'usable',
    member: { kind: 'frontSlot', slot: 1 },
    op: 'gte',
    value: 2,
  };
  const html = renderWithI18n(
    React.createElement(BranchLogicConditionEditor, {
      condition,
      memberOptions: [
        { value: 'frontSlot:1', label: '前排 #1 · 阿尔托莉雅·卡斯特', group: 'front' },
        { value: 'instance:slot-1', label: '#1 阿尔托莉雅·卡斯特', group: 'slot' },
        { value: 'support', label: '助战 · 阿尔托莉雅·卡斯特', group: 'special' },
      ],
      formatCtx: { t: (key, opts) => zhT(key, opts) },
      advancedMode: false,
      maxWaves: 3,
      compact: false,
      autoSelectFirst: true,
      onChange: () => {},
    }),
  );
  assert.match(html, /data-testid="condition-quick-templates"/);
  assert.match(html, /主力手牌 ≥ 2/);
  assert.match(html, /主力宝具可用/);
  assert.match(html, /当前第 3 面/);
  assert.match(html, /data-testid="conditional-atom-editor"/);
  assert.match(html, /<optgroup label="跟随该从者（换人仍追踪）">/);
  assert.match(html, /<optgroup label="固定场上站位（前排 #1~#3）">/);
});

// ============================================================================
// ============================================================================
// Theme & 5-Locale Parity Guards across all Wave 3 Battle P1 files
// ============================================================================

test('Wave 3 Battle P1: zero hardcoded theme-violating neutral colors and 100% 5-locale parity for all new keys', () => {
  const modifiedComponents = [
    'FgoBattleStageEditor.tsx',
    'CardSettings.tsx',
    'PrioritySort.tsx',
    'SpamSettings.tsx',
    'SupportSettings.tsx',
    'SupportImageBrowser.tsx',
    'SupportImageImport.tsx',
    'SupportCaptureNamer.tsx',
    'SupportImagePicker.tsx',
    'CardPickEditorPanel.tsx',
    'BranchRouterModal.tsx',
    'ConditionExprBuilder.tsx',
  ];

  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  for (const rel of modifiedComponents) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.doesNotMatch(
      src,
      forbiddenColorPattern,
      `${rel} must not use hardcoded neutral colors or bg-accent text-white`,
    );
  }

  for (const [locale, pe, cb, core] of [
    ['zh-CN', partyEditorZhCN, conditionalBattleZhCN, coreUiZhCN],
    ['zh-TW', partyEditorZhTW, conditionalBattleZhTW, coreUiZhTW],
    ['en-US', partyEditorEnUS, conditionalBattleEnUS, coreUiEnUS],
    ['ja-JP', partyEditorJaJP, conditionalBattleJaJP, coreUiJaJP],
    ['ko-KR', partyEditorKoKR, conditionalBattleKoKR, coreUiKoKR],
  ] as const) {
    assert.ok(pe.cards.brave.trim(), `${locale} missing cards.brave`);
    assert.ok(pe.cards.rearrangeHint.trim(), `${locale} missing cards.rearrangeHint`);
    assert.ok(pe.spam.autoChooseTargetHint.trim(), `${locale} missing spam.autoChooseTargetHint`);
    assert.ok(pe.settings.applyReferences.trim(), `${locale} missing settings.applyReferences`);
    assert.ok(pe.supportLegacy.positioningNotice.trim(), `${locale} missing supportLegacy.positioningNotice`);
    assert.ok(cb.conditionalBattle.cardPick.advancedToggle.trim(), `${locale} missing cardPick.advancedToggle`);
    assert.ok(cb.conditionalBattle.member.groupTrackServant.trim(), `${locale} missing member.groupTrackServant`);
    assert.ok(cb.conditionalBattle.member.groupFixedFrontSlot.trim(), `${locale} missing member.groupFixedFrontSlot`);
    assert.ok(cb.conditionalBattle.logicEditor.templates.mainCardsGte2.trim(), `${locale} missing logicEditor.templates.mainCardsGte2`);
    assert.ok(core.questPicker.title.trim(), `${locale} missing questPicker.title`);
    assert.ok(core.questPicker.startFarmingDirectly.trim(), `${locale} missing questPicker.startFarmingDirectly`);
  }
});
