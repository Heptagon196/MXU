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
import {
  buildCriteriaFromSimulationSlot,
  emptyExtendedSupportCriteria,
  emptyPartyEditorConfig,
  validateExtendedSupportCriteria,
} from '../../src/fgaa/partyEditorConfig';
import type { CatalogEntry } from '../../src/fgaa/chaldeaCatalog';
import { partyEditorZhCN } from '../../src/fgaa/locales/zh-CN/partyEditor';
import { partyEditorZhTW } from '../../src/fgaa/locales/zh-TW/partyEditor';
import { partyEditorEnUS } from '../../src/fgaa/locales/en-US/partyEditor';
import { partyEditorJaJP } from '../../src/fgaa/locales/ja-JP/partyEditor';
import { partyEditorKoKR } from '../../src/fgaa/locales/ko-KR/partyEditor';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let battleLibraryPageMod: typeof import('../../src/fgaa/BattleLibraryPage.tsx');
let battleStoreMod: typeof import('../../src/fgaa/battleStore.ts');
let battleCollectionsStoreMod: typeof import('../../src/fgaa/ugc/battleCollectionsStore.ts');
let supportFilterMod: typeof import('../../src/fgaa/FormationSupportFilter.tsx');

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
    value: {},
  });
  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave2-battle-p0-${process.pid}`),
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

  battleLibraryPageMod = await server.ssrLoadModule('/src/fgaa/BattleLibraryPage.tsx');
  battleStoreMod = await server.ssrLoadModule('/src/fgaa/battleStore.ts');
  battleCollectionsStoreMod = await server.ssrLoadModule('/src/fgaa/ugc/battleCollectionsStore.ts');
  supportFilterMod = await server.ssrLoadModule('/src/fgaa/FormationSupportFilter.tsx');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// B-P0-2: BattleLibraryPage 9-Button Convergence into 2 Primary Entries + More Menus
// ============================================================================

test('B-P0-2: BattleLibraryPage converges list actions to 2 primary entries + More menu, and preserves Wave 1 & theme invariants', () => {
  const battleInitial = battleStoreMod.useBattleStore.getInitialState();
  const colInitial = battleCollectionsStoreMod.useBattleCollectionsStore.getInitialState();
  const prevBattleSnapshot = { ...battleInitial };
  const prevColSnapshot = { ...colInitial };
  try {
    // Zustand v5 passes closure-captured api.getInitialState() as getServerSnapshot during SSR.
    Object.assign(battleInitial, {
      library: {
        version: 1,
        entries: [
          {
            id: 'cfg-1',
            data: {
              autoskill_name: '90++ 3T 水伊吹',
              autoskill_cmd: 'a1,b1,4',
              battle_config_server: 'Cn',
            },
          },
        ],
      },
      selectedId: 'cfg-1',
      loading: false,
      saving: false,
      dirty: false,
      blocked: false,
      error: null,
      recoveryDraft: null,
      undoStacks: {},
      redoStacks: {},
    });
    Object.assign(colInitial, {
      loaded: true,
      loading: false,
      collections: [
        {
          id: 'col-1',
          kind: 'github_repo_subscription',
          name: '无限池合集',
          description: '2026 无限池 90++ 作业集',
          originUrl: 'https://github.com/example/fgaa-parties',
          entryIds: ['cfg-1'],
          tags: ['90++'],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      activeCollectionId: 'col-1',
      checkingIds: {},
      updatePreviews: {},
    });

    // 1. Default closed state: list top bar has ONLY 2 primary entries (New + Import/Get) + More (...)
    const closedHtml = renderWithI18n(
      React.createElement(battleLibraryPageMod.BattleLibraryPage, {}),
    );
    assert.match(closedHtml, /data-testid="battle-library-list-actions"/);
    assert.match(closedHtml, /data-testid="battle-library-new-btn"[^>]*class="[^"]*accent-action/);
    assert.match(closedHtml, /data-testid="battle-library-acquire-btn"/);
    assert.match(closedHtml, /data-testid="battle-library-list-more-btn"/);
    assert.match(closedHtml, /导入 \/ 获取/);
    assert.match(closedHtml, /90\+\+ 3T 水伊吹/, 'Configuration list item should be immediately visible');

    // Verify 9-button clutter is NOT rendered directly on first screen
    assert.doesNotMatch(closedHtml, /data-testid="battle-library-acquire-menu"/);
    assert.doesNotMatch(closedHtml, /data-testid="battle-library-list-more-menu"/);
    assert.doesNotMatch(closedHtml, /data-testid="battle-library-search-chaldea-teams-btn"/);
    assert.doesNotMatch(closedHtml, /data-testid="battle-library-pareto-btn"/);
    assert.doesNotMatch(closedHtml, /data-testid="battle-library-plaza-btn"/);
    assert.doesNotMatch(closedHtml, /data-testid="battle-library-subscribe-repo-btn"/);

    // Desktop header has clean title + save only (no duplicated management buttons)
    const headerMatch = /<header[^>]*data-testid="battle-library-desktop-header"[\s\S]*?<\/header>/.exec(
      closedHtml,
    );
    assert.ok(headerMatch, 'Desktop header should render');
    const headerButtons = headerMatch[0].match(/<button\b/g) ?? [];
    assert.equal(headerButtons.length, 1, 'Desktop header should only render Save button');

    // Detail top bar converges 7 buttons into AI Diagnose + Undo/Redo + More (...)
    const detailBarStart = closedHtml.indexOf('data-testid="battle-library-detail-topbar"');
    const detailContentStart = closedHtml.indexOf('flex flex-col gap-4', detailBarStart);
    assert.ok(detailBarStart >= 0 && detailContentStart > detailBarStart, 'Detail top bar should render');
    const detailBarSlice = closedHtml.slice(detailBarStart, detailContentStart);
    assert.match(detailBarSlice, /data-testid="battle-library-ai-diagnose-btn"/);
    assert.match(detailBarSlice, /data-testid="battle-library-detail-more-btn"/);
    assert.doesNotMatch(detailBarSlice, /data-testid="battle-library-detail-copy-btn"/);
    assert.doesNotMatch(detailBarSlice, /data-testid="battle-library-detail-delete-btn"/);
    assert.equal((detailBarSlice.match(/<button\b/g) ?? []).length, 4, 'Detail bar should have only AI Diagnose + Undo + Redo + More');

    // Active collection banner hides Export Archive / Export Repo Bundle / Share / Delete inside More (...)
    const colBannerStart = closedHtml.indexOf('data-testid="battle-library-collection-banner"');
    const colBannerEnd = closedHtml.indexOf('flex-1 min-h-0 flex', colBannerStart);
    assert.ok(colBannerStart >= 0 && colBannerEnd > colBannerStart, 'Active collection banner should render');
    const colBannerSlice = closedHtml.slice(colBannerStart, colBannerEnd);
    assert.match(colBannerSlice, /data-testid="battle-library-collection-more-btn"/);
    assert.doesNotMatch(
      colBannerSlice,
      /data-testid="battle-library-collection-export-archive-btn"/,
    );
    assert.doesNotMatch(
      colBannerSlice,
      /data-testid="battle-library-collection-export-repo-btn"/,
    );
    assert.equal(
      (colBannerSlice.match(/<button\b/g) ?? []).length,
      3,
      'Subscribed collection banner should only render Check Update + Manage Members + More',
    );

    // 2. Open "Import / Get" menu: all 4 acquisition paths reachable in 2 steps
    const acquireHtml = renderWithI18n(
      React.createElement(battleLibraryPageMod.BattleLibraryPage, { initialOpenMenu: 'acquire' }),
    );
    assert.match(acquireHtml, /data-testid="battle-library-acquire-menu"/);
    assert.match(acquireHtml, /data-testid="battle-library-import-local-btn"/);
    assert.match(acquireHtml, /data-testid="battle-library-plaza-btn"/);
    assert.match(acquireHtml, /data-testid="battle-library-search-chaldea-teams-btn"/);
    assert.match(acquireHtml, /data-testid="battle-library-subscribe-repo-btn"/);

    // 3. Open list "More (...)" menu: batch select, export all, new/manage collection, check updates, pareto
    const listMoreHtml = renderWithI18n(
      React.createElement(battleLibraryPageMod.BattleLibraryPage, { initialOpenMenu: 'listMore' }),
    );
    assert.match(listMoreHtml, /data-testid="battle-library-list-more-menu"/);
    assert.match(listMoreHtml, /data-testid="battle-library-select-mode-btn"/);
    assert.match(listMoreHtml, /data-testid="battle-library-export-all-btn"/);
    assert.match(listMoreHtml, /data-testid="battle-library-new-collection-btn"/);
    assert.match(listMoreHtml, /data-testid="battle-library-manage-collection-btn"/);
    assert.match(listMoreHtml, /data-testid="battle-library-check-updates-btn"/);
    assert.match(listMoreHtml, /data-testid="battle-library-pareto-btn"/);

    // 4. Open detail "More (...)" menu: copy, share, export, delete
    const detailMoreHtml = renderWithI18n(
      React.createElement(battleLibraryPageMod.BattleLibraryPage, {
        initialOpenMenu: 'detailMore',
      }),
    );
    assert.match(detailMoreHtml, /data-testid="battle-library-detail-more-menu"/);
    assert.match(detailMoreHtml, /data-testid="battle-library-detail-copy-btn"/);
    assert.match(detailMoreHtml, /data-testid="battle-library-detail-share-btn"/);
    assert.match(detailMoreHtml, /data-testid="battle-library-detail-export-btn"/);
    assert.match(detailMoreHtml, /data-testid="battle-library-detail-delete-btn"/);

    // 5. Open collection "More (...)" menu: share, export archive, export repo bundle, delete
    const colMoreHtml = renderWithI18n(
      React.createElement(battleLibraryPageMod.BattleLibraryPage, {
        initialOpenMenu: 'collectionMore',
      }),
    );
    assert.match(colMoreHtml, /data-testid="battle-library-collection-more-menu"/);
    assert.match(colMoreHtml, /data-testid="battle-library-collection-share-btn"/);
    assert.match(colMoreHtml, /data-testid="battle-library-collection-export-archive-btn"/);
    assert.match(colMoreHtml, /data-testid="battle-library-collection-export-repo-btn"/);
    assert.match(colMoreHtml, /data-testid="battle-library-collection-delete-btn"/);
  } finally {
    Object.assign(battleInitial, prevBattleSnapshot);
    Object.assign(colInitial, prevColSnapshot);
  }

  // Source-level theme, overlay, Escape, and Wave 1 layout order checks
  const src = readFileSync(resolve(fgaaDir, 'BattleLibraryPage.tsx'), 'utf8');
  assert.doesNotMatch(
    src,
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/,
  );
  assert.match(src, /mxu-overlay-surface/);
  assert.match(src, /event\.key === 'Escape'[\s\S]*?event\.preventDefault\(\);[\s\S]*?event\.stopPropagation\(\);/);
  assert.match(src, /includeIdentityBasics/);
  assert.match(src, /onOpenSkills=\{openEditor\}/);
});

// ============================================================================
// B-P0-4: FormationSupportFilter Auto-Sync, Progressive Disclosure & diff.field Localization
// ============================================================================

const sampleEntries: Record<string, CatalogEntry> = {
  'servant:504500': {
    id: 504500,
    name: '阿尔托莉雅·卡斯特',
    originalName: 'アルトリア・キャスター',
    translated: true,
    aliases: [],
    icon: null,
    classId: 5,
    transformId: 504599,
  },
  'craftEssence:940010': {
    id: 940010,
    name: '迦勒底午茶时光',
    originalName: 'カルデア・ティータイム',
    translated: true,
    aliases: [],
    icon: null,
  },
  'craftEssence:940020': {
    id: 940020,
    name: '黑之圣杯',
    originalName: '黒の聖杯',
    translated: true,
    aliases: [],
    icon: null,
  },
};

test('B-P0-4: clean formation auto-syncs core support criteria directly (no manual 3-source dropdown)', () => {
  const {
    FormationSupportFilter,
    buildAutoSyncedSupportCriteria,
    hasUnmigratedLegacySupportRules,
  } = supportFilterMod;

  assert.equal(hasUnmigratedLegacySupportRules(undefined), false);
  assert.equal(hasUnmigratedLegacySupportRules({}), false);
  assert.equal(
    hasUnmigratedLegacySupportRules({
      support_mode: 'Preferred',
      autoskill_support_class: 'None',
    }),
    false,
  );
  assert.equal(
    hasUnmigratedLegacySupportRules({ support_pref_servant_list: ['castoria.png'] }),
    true,
  );
  assert.equal(hasUnmigratedLegacySupportRules({ support_friends_only: true }), true);
  assert.equal(hasUnmigratedLegacySupportRules({ support_mode: 'First' }), true);

  const formation = emptyFormation();
  formation.slots[2].svtId = 504500;
  formation.slots[2].ceId = 940010;
  formation.slots[2].ceLimitBreak = true;

  // Even when partyEditor starts with legacy default, clean config auto-syncs servant, CE + MLB, and classTab
  const partyEditor = emptyPartyEditorConfig(2);
  const synced = buildAutoSyncedSupportCriteria(formation, partyEditor);
  assert.equal(synced.servantId, 504500);
  assert.equal(synced.classTab, 'class');
  assert.deepEqual(synced.normalCeCandidates, [
    { ceId: 940010, requireMlb: true, recordedMlb: true },
  ]);
  assert.deepEqual(validateExtendedSupportCriteria(synced), []);

  const html = renderWithI18n(
    React.createElement(FormationSupportFilter, {
      slotIndex: 2,
      formation,
      partyEditor,
      legacyConfig: {},
      entries: sampleEntries,
      region: 'cn',
      onCommit: () => {},
      onPickSupportServant: () => {},
      onPickSupportCe: () => {},
    }),
  );

  // Form is directly shown & synced with servant/CE, no legacy banner, no 3-source dropdown
  assert.match(html, /data-testid="support-primary-form"/);
  assert.match(html, /阿尔托莉雅·卡斯特/);
  assert.match(html, /迦勒底午茶时光/);
  assert.match(html, /要求满破/);
  assert.doesNotMatch(html, /data-testid="support-legacy-migration-banner"/);
  assert.doesNotMatch(html, /条件来源/);
  assert.doesNotMatch(html, /切换来源不会合并其他来源/);

  // Friends-only is a switch (role="switch"), NOT a 3-state <select>
  assert.match(html, /data-testid="support-friends-only-switch"[^>]*role="switch"|role="switch"[^>]*data-testid="support-friends-only-switch"/);
  assert.doesNotMatch(html, /仅限好友（与玩家助战独立）/);

  // Skill preset pills (Any / 310 / Custom) are visible on first screen
  assert.match(html, /data-testid="support-skill-preset-section"/);
  assert.match(html, /310（全10）/);
  assert.match(html, /自定义/);

  // Collapsible legacy compat entry preserved at bottom without clutter
  assert.match(html, /data-testid="support-legacy-compat-details"/);
});

test('B-P0-4: unmigrated legacy FGA rule shows one-click migration banner & migrates cleanly without validation errors', () => {
  const { FormationSupportFilter, migrateLegacySupportToCriteria } = supportFilterMod;

  const formation = emptyFormation();
  formation.slots[2].svtId = 504500;
  const partyEditor = emptyPartyEditorConfig(2);
  const legacyConfig = {
    support_mode: 'Preferred',
    autoskill_support_class: 'Caster',
    also_check_all: true,
    support_pref_servant_list: ['castoria.png'],
    support_max_ascended: true,
    support_skill_max_1: true,
    support_skill_max_2: true,
    support_skill_max_3: true,
    support_friends_only: true,
    support_grand_servant: true,
    support_bond_ce_effect: 'NP',
  };

  const migrated = migrateLegacySupportToCriteria(legacyConfig, formation, partyEditor);
  assert.equal(migrated.servantId, 504500);
  assert.equal(migrated.classTab, 'class');
  assert.equal(migrated.alsoCheckAll, true);
  assert.equal(migrated.maxAscended, true);
  assert.deepEqual(migrated.minSkillLevels, [10, 10, 10]);
  assert.equal(migrated.friendsOnly, true);
  assert.equal(migrated.grandSupport, true);
  assert.equal(migrated.bondCeEffect, 'np50');
  assert.deepEqual(validateExtendedSupportCriteria(migrated), []);

  // Even when no servant is set on formation, migration never produces dependent-constraint errors
  const emptyMigrated = migrateLegacySupportToCriteria(legacyConfig, emptyFormation(), partyEditor);
  assert.equal(emptyMigrated.servantId, null);
  assert.notEqual(emptyMigrated.classTab, 'class');
  assert.deepEqual(
    validateExtendedSupportCriteria(emptyMigrated).filter((i) => i.severity === 'error'),
    [],
  );

  // SSR shows migration banner with localized legacy mode/class (no raw "Preferred" / "Caster")
  const html = renderWithI18n(
    React.createElement(FormationSupportFilter, {
      slotIndex: 2,
      formation,
      partyEditor,
      legacyConfig,
      entries: sampleEntries,
      region: 'cn',
      onCommit: () => {},
      onPickSupportServant: () => {},
      onPickSupportCe: () => {},
    }),
  );
  assert.match(html, /data-testid="support-legacy-migration-banner"/);
  assert.match(html, /data-testid="support-migrate-from-legacy-btn"/);
  assert.match(html, /data-testid="support-keep-legacy-btn"/);
  assert.match(html, /按条件筛选/);
  assert.doesNotMatch(html, /模式：Preferred/);
});

test('B-P0-4: Advanced filters default collapsed with active count badge, and preserve all 16+ controls when expanded', () => {
  const {
    FormationSupportFilter,
    countActiveAdvancedSupportFilters,
    resolveSkillPresetMode,
  } = supportFilterMod;

  assert.equal(resolveSkillPresetMode([null, null, null], false), 'any');
  assert.equal(resolveSkillPresetMode([10, 10, 10], false), '310');
  assert.equal(resolveSkillPresetMode([10, 9, null], false), 'custom');
  assert.equal(resolveSkillPresetMode([null, null, null], true), 'custom');

  const emptyCriteria = emptyExtendedSupportCriteria({ servantId: 504500, classTab: 'class' });
  assert.equal(countActiveAdvancedSupportFilters(emptyCriteria), 0);

  const populatedCriteria = emptyExtendedSupportCriteria({
    servantId: 504500,
    classTab: 'class',
    formId: 0,
    minLevel: 90,
    minNpLevel: 2,
    maxAscended: true,
    minSkillLevels: [10, 9, null],
    minAppendLevels: [null, 10, null, null, 10],
    classScore: 30,
    grandScore: 10,
    grandSupport: true,
    bondCeEffect: 'np50',
    extraCeCandidates: [{ ceId: 940020, requireMlb: true }],
    allowStoryNpcFallback: true,
  });
  // formId(1) + minLevel(1) + minNpLevel(1) + maxAscended(1) + 2 appends(2) + classScore(1) + grandScore(1) + grandSupport(1) + bondCeEffect(1) + extraCe(1) + npcFallback(1) = 12
  assert.equal(countActiveAdvancedSupportFilters(populatedCriteria), 12);

  const formation = emptyFormation();
  formation.slots[2].svtId = 504500;
  const partyEditor = {
    ...emptyPartyEditorConfig(2),
    supportSource: 'formation' as const,
    formationSupportCriteria: populatedCriteria,
  };

  // Collapsed state: aria-expanded="false", active count badge visible, custom skills visible, advanced panel hidden
  const collapsedHtml = renderWithI18n(
    React.createElement(FormationSupportFilter, {
      slotIndex: 2,
      formation,
      partyEditor,
      legacyConfig: {},
      entries: sampleEntries,
      region: 'cn',
      onCommit: () => {},
      onPickSupportServant: () => {},
      onPickSupportCe: () => {},
    }),
  );
  assert.match(
    collapsedHtml,
    /data-testid="support-advanced-toggle"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-testid="support-advanced-toggle"/,
  );
  assert.match(collapsedHtml, /data-testid="support-advanced-active-count"[^>]*>已启用 12 项</);
  assert.match(collapsedHtml, /data-testid="support-custom-skills-panel"/);
  assert.doesNotMatch(collapsedHtml, /data-testid="support-advanced-panel"/);

  // Expanded state: all 16+ advanced controls present + plain-language scoreHint (no OCR jargon)
  const expandedHtml = renderWithI18n(
    React.createElement(FormationSupportFilter, {
      slotIndex: 2,
      formation,
      partyEditor,
      legacyConfig: {},
      entries: sampleEntries,
      region: 'cn',
      onCommit: () => {},
      onPickSupportServant: () => {},
      onPickSupportCe: () => {},
      initialAdvancedOpen: true,
    }),
  );
  assert.match(expandedHtml, /data-testid="support-advanced-panel"/);
  assert.match(expandedHtml, /形态限制/);
  assert.match(expandedHtml, /最低从者等级/);
  assert.match(expandedHtml, /最低宝具等级/);
  assert.match(expandedHtml, /要求满再临/);
  assert.match(expandedHtml, /追加技能 1/);
  assert.match(expandedHtml, /追加技能 5/);
  assert.match(expandedHtml, /职阶星图最低等级/);
  assert.match(expandedHtml, /冠位星图最低等级/);
  assert.match(expandedHtml, /data-testid="support-grand-switch"/);
  assert.match(expandedHtml, /第 2 格：羁绊礼装效果/);
  assert.match(expandedHtml, /第 3 格：追加礼装候选/);
  assert.match(expandedHtml, /黑之圣杯/);
  assert.match(expandedHtml, /data-testid="support-npc-fallback-switch"/);
  assert.doesNotMatch(expandedHtml, /斜杠后半段/);
});

test('B-P0-4: diff.field and diff values are fully localized across all 5 locales with zero raw code keys', () => {
  const { formatSupportDiffField, formatSupportDiffValue } = supportFilterMod;

  const formation = emptyFormation();
  formation.slots[2] = {
    ...formation.slots[2],
    svtId: 504500,
    transformId: 504599,
    lv: 100,
    tdLv: 5,
    limitCount: 4,
    skillLvs: [10, 10, 10],
    appendLvs: [10, 10, 1, 1, 10],
    ceId: 940010,
    ceLimitBreak: true,
    grandSvt: true,
    grandBondEquipSkillChange: true,
    rewardEquip: { id: 940020, lv: 100, limitBreak: true },
  };

  const { diffs } = buildCriteriaFromSimulationSlot(
    formation.slots[2],
    emptyExtendedSupportCriteria(),
  );
  assert.ok(diffs.length >= 15, `Expected full set of simulation diffs, got ${diffs.length}`);

  const rawCodeFields = new Set([
    'servantId',
    'formId',
    'minLevel',
    'minNpLevel',
    'maxAscended',
    'grandSupport',
    'normalCeCandidates',
    'bondCeEffect',
    'extraCeCandidates',
    'minSkillLevels.0',
    'minSkillLevels.1',
    'minSkillLevels.2',
    'minAppendLevels.0',
    'minAppendLevels.1',
    'minAppendLevels.2',
    'minAppendLevels.3',
    'minAppendLevels.4',
    'classTab',
    'alsoCheckAll',
    'alsoCheckMix',
    'classScore',
    'grandScore',
    'friendsOnly',
    'friendNames',
    'allowStoryNpcFallback',
    'memberType',
  ]);

  for (const locale of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const) {
    const tLoc = mxuI18n.default.getFixedT(locale, 'fgaa') as TFunction<'fgaa'>;
    for (const diff of diffs) {
      const label = formatSupportDiffField(diff.field, tLoc);
      assert.ok(label.trim().length > 0, `${locale} returned empty label for ${diff.field}`);
      assert.notEqual(label, diff.field, `${locale} exposed raw diff.field "${diff.field}"`);
    }
    for (const field of rawCodeFields) {
      const label = formatSupportDiffField(field, tLoc);
      assert.notEqual(label, field, `${locale} exposed raw code key "${field}"`);
    }
  }

  // Spot-check zh-CN readable field labels & formatted values
  assert.equal(formatSupportDiffField('minLevel', zhT), '最低从者等级');
  assert.equal(formatSupportDiffField('minSkillLevels.0', zhT), '主动技能 1 最低等级');
  assert.equal(formatSupportDiffField('minAppendLevels.4', zhT), '追加技能 5 最低等级');
  assert.equal(formatSupportDiffField('normalCeCandidates', zhT), '普通礼装候选');
  assert.equal(formatSupportDiffValue('servantId', 504500, sampleEntries, zhT), '阿尔托莉雅·卡斯特');
  assert.equal(formatSupportDiffValue('minLevel', 100, sampleEntries, zhT), 'Lv.100');
  assert.equal(
    formatSupportDiffValue('normalCeCandidates', '940010:MLB', sampleEntries, zhT),
    '迦勒底午茶时光 (满破)',
  );
  assert.equal(formatSupportDiffValue('bondCeEffect', 'np50', sampleEntries, zhT), 'NP 50%');
  assert.equal(formatSupportDiffValue('maxAscended', true, sampleEntries, zhT), '是');
  assert.equal(formatSupportDiffValue('minLevel', null, sampleEntries, zhT), '不限');

  // Verify scoreHint OCR jargon is gone across all 5 locales & battleLibraryMenu keys exist in all 5 locales
  for (const [locale, bundle] of [
    ['zh-CN', partyEditorZhCN],
    ['zh-TW', partyEditorZhTW],
    ['en-US', partyEditorEnUS],
    ['ja-JP', partyEditorJaJP],
    ['ko-KR', partyEditorKoKR],
  ] as const) {
    assert.doesNotMatch(
      bundle.formation.supportFilter.scoreHint,
      /斜杠后半段|斜線後半段|after \/|スラッシュ後半|슬래시 뒤/,
      `${locale} scoreHint must use plain language instead of slash-OCR jargon`,
    );
    assert.ok(bundle.battleLibraryMenu.importAndGet.trim(), `${locale} missing importAndGet`);
    assert.ok(bundle.battleLibraryMenu.importLocal.trim(), `${locale} missing importLocal`);
    assert.ok(bundle.battleLibraryMenu.listMoreAria.trim(), `${locale} missing listMoreAria`);
    assert.ok(bundle.battleLibraryMenu.detailMoreAria.trim(), `${locale} missing detailMoreAria`);
    assert.ok(
      bundle.battleLibraryMenu.collectionMoreAria.trim(),
      `${locale} missing collectionMoreAria`,
    );
  }

  // Ensure FormationSupportFilter.tsx never renders raw `{diff.field}` directly
  const filterSrc = readFileSync(resolve(fgaaDir, 'FormationSupportFilter.tsx'), 'utf8');
  assert.doesNotMatch(filterSrc, /\{diff\.field\}:/);
  assert.doesNotMatch(filterSrc, /supportCriteriaSources/);
});
