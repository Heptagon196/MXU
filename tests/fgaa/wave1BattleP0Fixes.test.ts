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
import { emptyPartyEditorConfig } from '../../src/fgaa/partyEditorConfig';
import { buildWorkspaceCheckReport } from '../../src/fgaa/partyWorkspace';
import type { CatalogEntry } from '../../src/fgaa/chaldeaCatalog';
import type { MemberInstance, RosterSnapshot } from '../../src/fgaa/actionRoster';
import { partyEditorZhCN } from '../../src/fgaa/locales/zh-CN/partyEditor';
import { partyEditorZhTW } from '../../src/fgaa/locales/zh-TW/partyEditor';
import { partyEditorEnUS } from '../../src/fgaa/locales/en-US/partyEditor';
import { partyEditorJaJP } from '../../src/fgaa/locales/ja-JP/partyEditor';
import { partyEditorKoKR } from '../../src/fgaa/locales/ko-KR/partyEditor';
import { navigationZhCN } from '../../src/fgaa/locales/zh-CN/navigation';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let battleSettingsMod: typeof import('../../src/fgaa/BattleSettings.tsx');
let chaldeaBattleMod: typeof import('../../src/fgaa/ChaldeaBattleSettings.tsx');
let questVariantMod: typeof import('../../src/fgaa/QuestVariantSettings.tsx');
let formationEditorMod: typeof import('../../src/fgaa/FormationEditor.tsx');
let classBoardsMod: typeof import('../../src/fgaa/FormationClassBoards.tsx');
let allowedSkillsMod: typeof import('../../src/fgaa/FormationAllowedSkills.tsx');
let extraPassivesMod: typeof import('../../src/fgaa/FormationExtraPassives.tsx');
let turnWorkspaceMod: typeof import('../../src/fgaa/FormationTurnWorkspace.tsx');
let workspaceCheckMod: typeof import('../../src/fgaa/FormationWorkspaceCheck.tsx');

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
  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave1-battle-p0-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    appType: 'custom',
  });
  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  await mxuI18n.setLanguage('zh-CN');
  await fgaaI18n.ensureFgaaLocaleLoaded('zh-CN');
  zhT = mxuI18n.default.getFixedT('zh-CN', 'fgaa') as TFunction<'fgaa'>;

  battleSettingsMod = await server.ssrLoadModule('/src/fgaa/BattleSettings.tsx');
  chaldeaBattleMod = await server.ssrLoadModule('/src/fgaa/ChaldeaBattleSettings.tsx');
  questVariantMod = await server.ssrLoadModule('/src/fgaa/QuestVariantSettings.tsx');
  formationEditorMod = await server.ssrLoadModule('/src/fgaa/FormationEditor.tsx');
  classBoardsMod = await server.ssrLoadModule('/src/fgaa/FormationClassBoards.tsx');
  allowedSkillsMod = await server.ssrLoadModule('/src/fgaa/FormationAllowedSkills.tsx');
  extraPassivesMod = await server.ssrLoadModule('/src/fgaa/FormationExtraPassives.tsx');
  turnWorkspaceMod = await server.ssrLoadModule('/src/fgaa/FormationTurnWorkspace.tsx');
  workspaceCheckMod = await server.ssrLoadModule('/src/fgaa/FormationWorkspaceCheck.tsx');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// B-P0-1: Android Quest Picker, Unified Server/BFGO, Auto Variants, Unified Support,
//         Compact Nav Hint, Reordered Detail & Advanced Strategy Summary Badges
// ============================================================================

test('B-P0-1: ChaldeaBattleSettings renders quest picker and phase select on Android (no !android dead end)', () => {
  const src = readFileSync(resolve(fgaaDir, 'ChaldeaBattleSettings.tsx'), 'utf8');
  assert.doesNotMatch(src, /!android/, 'ChaldeaBattleSettings must not hide quest/catalog controls on Android');
  assert.doesNotMatch(src, /catalog\.newReferencesActive|catalog\.legacyReferencesActive|catalog\.useLegacy/);

  // Simulate Android runtime environment and verify SSR renders quest picker & phase dropdown
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = { __FGAA_ANDROID__: true };
  try {
    const html = renderWithI18n(
      React.createElement(chaldeaBattleMod.ChaldeaBattleSettings, {
        data: {
          fgaa_chaldea: {
            version: 1,
            region: 'cn',
            quest: { id: 93000002, phase: 3 },
          },
        },
        effectiveRegion: 'cn',
        onChanged: () => {},
      }),
    );
    assert.match(html, /data-testid="chaldea-quest-picker-btn"/);
    assert.match(html, /目标关卡/);
    assert.match(html, /关卡阶段/);
    assert.doesNotMatch(html, /数据区服/);
    assert.doesNotMatch(html, /历史引用/);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

test('B-P0-1: unified server merges data region and FGA server, uses 国际服, and preserves BFGO secondary toggle', () => {
  const {
    applyUnifiedServerChange,
    fgaServerForRegion,
    resolveUnifiedServerState,
    supportsBfgoRegion,
    BattleSettings,
  } = battleSettingsMod;

  assert.equal(partyEditorZhCN.catalog.regions.na, '国际服');
  assert.equal(partyEditorZhTW.catalog.regions.na, '國際服');
  assert.equal(zhT('catalog.regions.na'), '国际服');

  assert.equal(supportsBfgoRegion('jp'), true);
  assert.equal(supportsBfgoRegion('na'), true);
  assert.equal(supportsBfgoRegion('cn'), false);
  assert.equal(supportsBfgoRegion('tw'), false);
  assert.equal(supportsBfgoRegion('kr'), false);
  assert.equal(fgaServerForRegion('na', false), 'En');
  assert.equal(fgaServerForRegion('na', true), 'En BFGO');
  assert.equal(fgaServerForRegion('jp', true), 'Jp BFGO');

  assert.deepEqual(resolveUnifiedServerState({ battle_config_server: 'En BFGO' }), {
    region: 'na',
    bfgo: true,
    unknownServer: null,
  });

  const switchedToNa = applyUnifiedServerChange(
    {
      battle_config_server: 'Cn',
      fgaa_chaldea: { version: 1, region: 'cn', quest: { id: 93000001, phase: 3, enemyHash: 'oldhash' } },
    },
    'na',
    false,
  );
  assert.equal(switchedToNa.battle_config_server, 'En');
  assert.equal((switchedToNa.fgaa_chaldea as Record<string, unknown>).region, 'na');
  assert.equal(
    ((switchedToNa.fgaa_chaldea as Record<string, unknown>).quest as Record<string, unknown>).enemyHash,
    undefined,
  );

  const toggledBfgo = applyUnifiedServerChange(
    {
      battle_config_server: 'En',
      fgaa_chaldea: { version: 1, region: 'na', quest: { id: 93000001, phase: 3, enemyHash: 'keepme' } },
    },
    'na',
    true,
  );
  assert.equal(toggledBfgo.battle_config_server, 'En BFGO');
  assert.equal(
    ((toggledBfgo.fgaa_chaldea as Record<string, unknown>).quest as Record<string, unknown>).enemyHash,
    'keepme',
  );

  // SSR: CN hides BFGO toggle and shows 国际服 in options; NA shows BFGO secondary toggle
  const cnHtml = renderWithI18n(
    React.createElement(BattleSettings, {
      data: { battle_config_server: 'Cn', fgaa_chaldea: { version: 1, region: 'cn' } },
      onChanged: () => {},
    }),
  );
  assert.match(cnHtml, /国际服/);
  assert.doesNotMatch(cnHtml, /美服/);
  assert.doesNotMatch(cnHtml, /data-testid="battle-bfgo-toggle-row"/);

  const naHtml = renderWithI18n(
    React.createElement(BattleSettings, {
      data: { battle_config_server: 'En BFGO', fgaa_chaldea: { version: 1, region: 'na' } },
      onChanged: () => {},
    }),
  );
  assert.match(naHtml, /data-testid="battle-bfgo-toggle-row"/);
  assert.match(naHtml, /BetterFGO/);
});

test('B-P0-1: QuestVariantSettings auto-probes and only shows when >=2 enemy variants with enemy lineup summary', () => {
  const { shouldShowQuestVariantSelector, summarizeQuestVariantPreview } = questVariantMod;

  assert.equal(shouldShowQuestVariantSelector(null, undefined), false);
  assert.equal(shouldShowQuestVariantSelector([], undefined), false);
  assert.equal(shouldShowQuestVariantSelector(['only-hash'], undefined), false);
  assert.equal(shouldShowQuestVariantSelector(['h1', 'h2'], undefined), true);
  assert.equal(shouldShowQuestVariantSelector(['only-hash'], 'only-hash'), false);
  assert.equal(shouldShowQuestVariantSelector(['only-hash'], 'stale-hash'), true);

  const summary = summarizeQuestVariantPreview(
    {
      questId: 93000001,
      phase: 3,
      region: 'cn',
      questName: '测试本',
      enemyHash: 'deadbeef',
      battleBgUrl: null,
      stages: [
        {
          wave: 1,
          enemies: [
            { deckId: 0, npcId: 1, svtId: 1, name: '骷髅兵', icon: null, classId: 1, classIcon: null, lv: 50, hp: 20000, chargeTurn: 3, hpBars: 1, isRare: false },
            { deckId: 1, npcId: 2, svtId: 1, name: '骷髅兵', icon: null, classId: 1, classIcon: null, lv: 50, hp: 20000, chargeTurn: 3, hpBars: 1, isRare: false },
            { deckId: 2, npcId: 3, svtId: 1, name: '骷髅兵', icon: null, classId: 1, classIcon: null, lv: 50, hp: 20000, chargeTurn: 3, hpBars: 1, isRare: false },
          ],
        },
        {
          wave: 2,
          enemies: [
            { deckId: 0, npcId: 4, svtId: 2, name: '阿尔托莉雅', icon: null, classId: 1, classIcon: null, lv: 90, hp: 152000, chargeTurn: 5, hpBars: 1, isRare: false },
          ],
        },
      ],
    },
    zhT,
  );
  assert.match(summary, /第1面 骷髅兵×3/);
  assert.match(summary, /第2面 阿尔托莉雅/);
  assert.doesNotMatch(summary, /deadbeef/);

  const variantSrc = readFileSync(resolve(fgaaDir, 'QuestVariantSettings.tsx'), 'utf8');
  assert.doesNotMatch(variantSrc, /catalog\.loadEnemyVariants/);
  assert.doesNotMatch(variantSrc, /<option key=\{hash\} value=\{hash\}>\{hash\}<\/option>/);
});

test('B-P0-1: Advanced Battle Strategy defaults collapsed and displays compact summary badges for all non-default items', () => {
  const { collectAdvancedStrategyBadges, countLegacySupportItems, BattleSettings } = battleSettingsMod;

  assert.deepEqual(collectAdvancedStrategyBadges({}, zhT), []);

  const nonDefaultConfig = {
    card_priority: 'B,A,Q,WB,WA,WQ,RB,RA,RQ',
    shuffle_cards: 'NoEffective',
    shuffle_cards_wave: 2,
    spam_x: 'i,,i,,i,,i,,i,,i',
    add_raid_delay: true,
    raid_delay_seconds: '5',
    battle_config_mat: ['Proof', 'Bone'],
    support_friend_names_list: ['friendA.png'],
  };
  const badges = collectAdvancedStrategyBadges(nonDefaultConfig, zhT);
  assert.deepEqual(
    badges.map((b) => b.key),
    ['cards', 'shuffle', 'spam', 'raid', 'materials'],
  );
  assert.match(badges.find((b) => b.key === 'raid')!.label, /5s/);
  assert.match(badges.find((b) => b.key === 'materials')!.label, /2/);
  assert.match(badges.find((b) => b.key === 'shuffle')!.label, /W2/);
  assert.equal(countLegacySupportItems(nonDefaultConfig), 1);

  // SSR confirms collapsed state (aria-expanded="false") STILL renders all 5 badges on header
  const html = renderWithI18n(
    React.createElement(BattleSettings, { data: nonDefaultConfig, onChanged: () => {} }),
  );
  assert.match(html, /data-testid="advanced-battle-strategy-toggle"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-testid="advanced-battle-strategy-toggle"/);
  assert.match(html, /data-testid="advanced-strategy-badges"/);
  assert.match(html, /指令卡自定义/);
  assert.match(html, /洗牌：没有克制卡 \(W2\)/);
  assert.match(html, /技能\/宝具连发/);
  assert.match(html, /击退战 5s/);
  assert.match(html, /素材统计 2 项/);
  // Legacy FGA support compat also starts collapsed with configured count badge
  assert.match(html, /data-testid="legacy-fga-support-toggle"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-testid="legacy-fga-support-toggle"/);
  assert.match(html, /旧版 FGA 图片兼容/);
  assert.match(html, /已配 1 项/);

  const settingsSrc = readFileSync(resolve(fgaaDir, 'BattleSettings.tsx'), 'utf8');
  assert.doesNotMatch(settingsSrc, /\bbg-white\b|\bbg-gray-\d+|\bbg-slate-\d+|\bbg-accent\s+text-white\b/);
});

test('B-P0-1: BattleLibraryPage uses natural 5-step linear flow without CSS order hacks or removed PartyNavigationPanel', () => {
  const libSrc = readFileSync(resolve(fgaaDir, 'BattleLibraryPage.tsx'), 'utf8');
  assert.doesNotMatch(libSrc, /PartyNavigationPanel/);
  assert.doesNotMatch(libSrc, /\[\&>\.fga-skill-hero\]:order-/);
  assert.match(libSrc, /includeIdentityBasics/);
  assert.match(libSrc, /onOpenSkills=\{openEditor\}/);

  // Verify natural DOM order: 1. Basics -> 2. Formation & Quest -> 3. Skills -> 4. Support -> 5. Advanced Strategy
  const html = renderWithI18n(
    React.createElement(battleSettingsMod.BattleSettings, {
      data: {
        autoskill_name: '90++ 3T',
        autoskill_cmd: 'a1b14,#,c1d15,#,e1f16',
        battle_config_server: 'Cn',
        fgaa_chaldea: {
          version: 1,
          region: 'cn',
          formation: {
            version: 1,
            supportSlot: 2,
            slots: [
              { svtId: 100100, ceId: 940001, lv: 90, limitCount: 4, tdLv: 1, atkFou: 1000, hpFou: 1000, ceLv: 20, ceLimitBreak: true, skillLvs: [10, 10, 10], appendLvs: [null, 10, null, null, null], cardStrengthens: [null, null, null, null, null] },
              { svtId: 504500, ceId: null, lv: 90, limitCount: 4, tdLv: 1, atkFou: 1000, hpFou: 1000, ceLv: null, ceLimitBreak: null, skillLvs: [10, 10, 10], appendLvs: [null, 10, null, null, null], cardStrengthens: [null, null, null, null, null] },
              { svtId: 504500, ceId: 940010, lv: 90, limitCount: 4, tdLv: 1, atkFou: 1000, hpFou: 1000, ceLv: 20, ceLimitBreak: true, skillLvs: [10, 10, 10], appendLvs: [null, 10, null, null, null], cardStrengthens: [null, null, null, null, null] },
              { svtId: null, ceId: null, lv: null, limitCount: null, tdLv: null, atkFou: null, hpFou: null, ceLv: null, ceLimitBreak: null, skillLvs: [null, null, null], appendLvs: [null, null, null, null, null], cardStrengthens: [null, null, null, null, null] },
              { svtId: null, ceId: null, lv: null, limitCount: null, tdLv: null, atkFou: null, hpFou: null, ceLv: null, ceLimitBreak: null, skillLvs: [null, null, null], appendLvs: [null, null, null, null, null], cardStrengthens: [null, null, null, null, null] },
              { svtId: null, ceId: null, lv: null, limitCount: null, tdLv: null, atkFou: null, hpFou: null, ceLv: null, ceLimitBreak: null, skillLvs: [null, null, null], appendLvs: [null, null, null, null, null], cardStrengthens: [null, null, null, null, null] },
            ],
            mysticCode: { id: 20, level: 10 },
          },
        },
      },
      onChanged: () => {},
      onOpenSkills: () => {},
      includeIdentityBasics: true,
    }),
  );

  const basicsIdx = html.indexOf('data-testid="battle-basics-card"');
  const formationIdx = html.indexOf('data-testid="chaldea-battle-settings"');
  const previewIdx = html.indexOf('data-testid="chaldea-formation-preview"');
  const skillIdx = html.indexOf('data-testid="battle-skill-section"');
  const supportIdx = html.indexOf('data-testid="unified-support-card"');
  const advancedIdx = html.indexOf('data-testid="advanced-battle-strategy-card"');

  assert.ok(basicsIdx > -1 && formationIdx > basicsIdx, 'Step 2 Formation must follow Step 1 Basics');
  assert.ok(previewIdx > formationIdx, 'Formation 6-slot preview must render inside Step 2');
  assert.ok(skillIdx > formationIdx, 'Step 3 Skills must follow Step 2 Formation & Quest');
  assert.ok(supportIdx > skillIdx, 'Step 4 Support must follow Step 3 Skills');
  assert.ok(advancedIdx > supportIdx, 'Step 5 Advanced Strategy must follow Step 4 Support');
  // Single primary support path: when formation support is configured, show formation primary card & hide duplicate catalog servant/CE pickers
  assert.match(html, /data-testid="support-active-source-badge"[^>]*>[\s\S]*?生效来源：编队助战/);
  assert.match(html, /data-testid="support-formation-primary-card"/);
  assert.doesNotMatch(html, /aria-label="选择从者"/);
});

// ============================================================================
// B-P0-3: FormationEditor ConfirmDialog, Progressive Disclosure & Zero Naked IDs
// ============================================================================

test('B-P0-3: FormationEditor protects clearing entire party with destructive ConfirmDialog at z-[1350]', () => {
  const src = readFileSync(resolve(fgaaDir, 'FormationEditor.tsx'), 'utf8');
  assert.match(src, /data-testid="formation-clear-party-btn"[\s\S]*?onClick=\{\(\) => setClearConfirmOpen\(true\)\}/);
  assert.doesNotMatch(src, /aria-label=\{t\('formation\.remove'\)\}[\s\S]{0,160}onClick=\{\(\) => onSave\(null\)\}/);
  assert.match(
    src,
    /<ConfirmDialog[\s\S]*?open=\{clearConfirmOpen\}[\s\S]*?destructive[\s\S]*?zIndexClass="z-\[1350\]"/,
  );
});

test('B-P0-3: Tab 1 form/versions conditional, Tab 2 grand progressive, Tab 3 class boards collapsed with summary & zero naked IDs', () => {
  const { shouldShowFormAndVersions } = formationEditorMod;
  const { countCustomClassBoardStats, FormationClassBoards } = classBoardsMod;

  const formation = emptyFormation();
  const singleVersionEntry: CatalogEntry = {
    id: 504500,
    name: '阿尔托莉雅·卡斯特',
    originalName: 'アルトリア・キャスター',
    translated: true,
    aliases: [],
    icon: null,
    classId: 5,
    skillChoices: [{ id: 111, slot: 1, name: '希望之领袖气质', strengthStatus: 0 }],
    npChoices: [{ id: 222, slot: 1, name: '围绕我等星辰之环', strengthStatus: 0 }],
    classBoards: [
      { id: 5, name: 'Caster', grand: false, squares: [{ id: 101, name: '魔力放出', level: 1 }] },
      { id: 10005, name: 'Grand Caster', grand: true, squares: [{ id: 201, name: '冠位加成', level: 1 }] },
    ],
    allowedExtraSkills: [{ id: 940382, name: '活动特攻', eventId: 1, eventName: '测试活动', groupId: 1 }],
    extraPassives: [{ id: 940474, name: '活动被动', events: ['测试活动'], minBond: 0, hidden: false }],
  };
  const slot = {
    ...formation.slots[0],
    svtId: 504500,
    skillIds: [111, null, null] as [number | null, number | null, number | null],
    tdId: 222,
    classBoardSquares: [101],
    classStatistics: [{ classId: 5, type: 2, typeVal: 120 }],
  };

  assert.equal(shouldShowFormAndVersions(slot, 1, singleVersionEntry, singleVersionEntry), false);
  assert.equal(shouldShowFormAndVersions(slot, 2, singleVersionEntry, singleVersionEntry), true);
  assert.equal(countCustomClassBoardStats(slot, 5), 1);

  // SSR FormationClassBoards: default collapsed (no open=""), quick buttons visible, summary shows counts, NO naked square ID "· 101"
  const boardsHtml = renderWithI18n(
    React.createElement(FormationClassBoards, {
      slot,
      entry: singleVersionEntry,
      onChange: () => {},
    }),
  );
  assert.match(boardsHtml, /全部启用/);
  assert.match(boardsHtml, /全部清空/);
  assert.match(boardsHtml, /普通 1\/1 · 冠位 0\/1 · 统计已设 1 项/);
  assert.doesNotMatch(boardsHtml, /<details[^>]*\bopen\b/);
  assert.doesNotMatch(boardsHtml, /· 101|· 201/);

  const stripTags = (markup: string) => markup.replace(/<[^>]+>/g, ' ');

  // SSR AllowedSkills & ExtraPassives: zero naked numeric IDs in visible text
  const allowedHtml = renderWithI18n(
    React.createElement(allowedSkillsMod.FormationAllowedSkills, {
      selected: [940382],
      entry: singleVersionEntry,
      onChange: () => {},
    }),
  );
  assert.match(stripTags(allowedHtml), /活动特攻/);
  assert.doesNotMatch(stripTags(allowedHtml), /940382/);

  const extraHtml = renderWithI18n(
    React.createElement(extraPassivesMod.FormationExtraPassives, {
      selected: [940474],
      entry: singleVersionEntry,
      onChange: () => {},
    }),
  );
  assert.match(stripTags(extraHtml), /活动被动/);
  assert.doesNotMatch(stripTags(extraHtml), /940474/);

  const editorSrc = readFileSync(resolve(fgaaDir, 'FormationEditor.tsx'), 'utf8');
  assert.match(editorSrc, /\{showFormAndVersionsSection && \(\s*<details/);
  assert.doesNotMatch(editorSrc, /<FormationClassBoards\s+defaultOpen/);
  assert.match(editorSrc, /\{slot\.grandSvt && \(\s*<>/);

  for (const file of [
    'FormationEditor.tsx',
    'FormationClassBoards.tsx',
    'FormationCustomPassives.tsx',
    'FormationAllowedSkills.tsx',
    'FormationExtraPassives.tsx',
  ]) {
    const src = readFileSync(resolve(fgaaDir, file), 'utf8');
    assert.doesNotMatch(src, /·\s*\{[^}]*\.id\}/, `${file} must not append raw · {item.id}`);
    assert.doesNotMatch(src, /`ID \$\{/, `${file} must not render raw "ID \${...}"`);
  }
});

// ============================================================================
// B-P0-5: Remove Medusa Dev Fixture & Full 5-Locale Localization
// ============================================================================

test('B-P0-5: FormationWorkspaceCheck removes Medusa dev fixture & renders localized issues with zero hardcoded English', () => {
  const { formatSkillPlanError, formatWorkspaceIssueDetail, formatWorkspaceIssueTitle, FormationWorkspaceCheck } =
    workspaceCheckMod;

  const checkSrc = readFileSync(resolve(fgaaDir, 'FormationWorkspaceCheck.tsx'), 'utf8');
  assert.doesNotMatch(checkSrc, /workspace-check-kernel-section/);
  assert.doesNotMatch(checkSrc, /runMedusaConditionalBranchesOnKernel/);
  assert.doesNotMatch(checkSrc, /93000001/);
  assert.doesNotMatch(checkSrc, /'Battle Win'|'Failed'|'Completed'|\bDMG\b|\bsteps\b/);

  assert.equal(formatWorkspaceIssueTitle({ code: 'actor_mismatch_after_swap_change' }, zhT), '换人后施术从者身份不匹配');
  assert.equal(formatWorkspaceIssueTitle({ code: 'cost_unknown:missing_catalog_entry' }, zhT), '存在未知 COST 项（缺少 Chaldea 资料）');
  assert.equal(formatWorkspaceIssueDetail({ code: 'support_servant_unconfirmed_for_simulation', detail: 'slot 3' }, zhT), '位置 3');
  assert.equal(formatWorkspaceIssueDetail({ code: 'actor_mismatch_after_swap_change', detail: 'W1 T2 #3' }, zhT), '第 1 面 第 2 回合 · 第 3 步');
  assert.equal(formatSkillPlanError('unknownCommand:z', zhT), '包含无法识别的技能指令字符（z）');

  const formation = emptyFormation();
  formation.slots[0].svtId = 504500;
  const partyEditor = emptyPartyEditorConfig(formation.supportSlot);
  const report = buildWorkspaceCheckReport({
    formation,
    partyEditor,
    legacyConfig: { autoskill_cmd: 'a1,d1,4' },
    catalog: {},
  });

  const html = renderWithI18n(
    React.createElement(FormationWorkspaceCheck, {
      report,
      onJump: () => {},
      formation,
      partyEditor,
      skillCommand: 'a1,d1,4',
    }),
  );
  assert.doesNotMatch(html, /workspace-check-kernel-section/);
  assert.doesNotMatch(html, /support_servant_unconfirmed_for_simulation|empty_actor_slot|cost_unknown:/);
  assert.match(html, /助战位尚未指定具体从者/);
  assert.match(html, /施术槽位为空/);
});

test('B-P0-5: FormationTurnWorkspace replaces raw instanceId and action.type across all 5 locales', () => {
  const { formatTimelineMemberLabel, FormationTurnWorkspace } = turnWorkspaceMod;

  const turnsSrc = readFileSync(resolve(fgaaDir, 'FormationTurnWorkspace.tsx'), 'utf8');
  assert.doesNotMatch(turnsSrc, /<code>\{step\.action\.type\}<\/code>/);
  assert.doesNotMatch(turnsSrc, /\[.*instanceId/);

  const member: MemberInstance = {
    instanceId: 'slot-1',
    initialSlot: 0,
    svtId: 504500,
    memberType: 'own',
    isSupport: false,
    identityKnown: true,
    isOccupied: true,
  };
  const backMember: MemberInstance = {
    instanceId: 'slot-4',
    initialSlot: 3,
    svtId: 504500,
    memberType: 'player_support',
    isSupport: true,
    identityKnown: true,
    isOccupied: true,
  };
  const roster: RosterSnapshot = {
    frontline: [member, null, null],
    backline: [backMember, null, null],
    retreated: [],
  };
  const catalogEntries: Record<string, CatalogEntry> = {
    'servant:504500': {
      id: 504500,
      name: '阿尔托莉雅·卡斯特',
      originalName: 'アルトリア・キャスター',
      translated: true,
      aliases: [],
      icon: null,
    },
  };

  assert.equal(formatTimelineMemberLabel(member, roster, catalogEntries, zhT), '前排 #1 · 阿尔托莉雅·卡斯特');
  assert.equal(formatTimelineMemberLabel(backMember, roster, catalogEntries, zhT), '后排 #1 · 阿尔托莉雅·卡斯特 (助战)');

  // SSR FormationTurnWorkspace renders localized action.type, conflict label, and "前排 #1 · 阿尔托莉雅·卡斯特"
  const formation = emptyFormation();
  formation.slots[0].svtId = 504500;
  const partyEditor = emptyPartyEditorConfig(formation.supportSlot);
  const report = buildWorkspaceCheckReport({
    formation,
    partyEditor,
    legacyConfig: { autoskill_cmd: 'a1,d1,4' },
    catalog: catalogEntries,
  });
  const html = renderWithI18n(
    React.createElement(FormationTurnWorkspace, {
      formation,
      partyEditor,
      skillCommand: 'a1,d1,4',
      entries: catalogEntries,
      report,
    }),
  );
  assert.match(html, /从者技能/);
  assert.match(html, /攻击 \/ 宝具/);
  assert.match(html, /前排 #1 · 阿尔托莉雅·卡斯特/);
  assert.match(html, /施术槽位为空/);
  assert.doesNotMatch(html, /slot-1|servantSkill|empty_actor_slot/);

  for (const [locale, bundle] of [
    ['zh-CN', partyEditorZhCN],
    ['zh-TW', partyEditorZhTW],
    ['en-US', partyEditorEnUS],
    ['ja-JP', partyEditorJaJP],
    ['ko-KR', partyEditorKoKR],
  ] as const) {
    for (const actionType of ['servantSkill', 'masterSkill', 'commandSpell', 'enemyTarget', 'orderChange', 'attack'] as const) {
      assert.ok(bundle.formation.workspace.turns.actionTypes[actionType]?.trim(), `${locale} missing actionType ${actionType}`);
    }
    for (const issueCode of [
      'actor_mismatch_after_swap_change',
      'empty_actor_slot',
      'party_cost_over_limit',
      'support_servant_unconfirmed_for_simulation',
      'dangling_branch_target',
      'converge_wave_mismatch',
    ] as const) {
      assert.ok(bundle.formation.workspace.check.issueCodes[issueCode]?.trim(), `${locale} missing issueCode ${issueCode}`);
    }
  }
});
