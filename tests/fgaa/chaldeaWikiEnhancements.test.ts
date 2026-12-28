import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  attributeLabel,
  formatNumericStat,
  genderLabel,
  npCardShortLabel,
  npTypeLabel,
  obtainLabel,
} from '../../src/fgaa/chaldea/wikiHelpers.ts';
import {
  EMPTY_SERVANT_PANEL_FILTERS,
  EMPTY_SERVANT_QUICK_FILTERS,
  arePanelFiltersEqual,
  buildAdvancedTraitTransfer,
  buildAppliedPanelSummary,
  clonePanelFilters,
  countActivePanelFilters,
  filterAndSortServants,
  filterServants,
  hasAnyQuickServantFilter,
  hasAnyServantFilter,
  removePanelFilterChip,
  resolveServantDisplayMeta,
  sortServants,
  type ServantPanelFilters,
  type ServantQuickFilters,
} from '../../src/fgaa/chaldea/servantListLogic.ts';
import { evaluateTraitExpr } from '../../src/fgaa/chaldea/wikiTraitExpr.ts';
import {
  useChaldeaDataStore,
  type ChaldeaDataStatus,
  type WikiIndexSection,
  type WikiServantSummary,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';
import { useHostReadinessStore } from '../../src/fgaa/hostReadinessStore.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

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

let viteServer: ViteDevServer;
let ServantDesktopTableMod: typeof import('../../src/fgaa/chaldea/ServantDesktopTable.tsx');
let ServantDetailTocMod: typeof import('../../src/fgaa/chaldea/ServantDetailToc.tsx');

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  ServantDesktopTableMod = (await viteServer.ssrLoadModule(
    '/src/fgaa/chaldea/ServantDesktopTable.tsx',
  )) as typeof import('../../src/fgaa/chaldea/ServantDesktopTable.tsx');
  ServantDetailTocMod = (await viteServer.ssrLoadModule(
    '/src/fgaa/chaldea/ServantDetailToc.tsx',
  )) as typeof import('../../src/fgaa/chaldea/ServantDetailToc.tsx');
});

after(async () => {
  if (viteServer) {
    await viteServer.close();
  }
});

function makeServant(overrides: Partial<WikiServantSummary> = {}): WikiServantSummary {
  return {
    id: 100100,
    collectionNo: 2,
    nameCn: '阿尔托莉雅·潘德拉贡',
    nameTw: '阿爾托莉雅·潘德拉貢',
    nameJp: 'アルトリア・ペンドラゴン',
    nameEn: 'Altria Pendragon',
    nameKr: '아르토리아 펜드래건',
    aliases: ['呆毛王', '蓝呆'],
    classId: 1,
    className: 'Saber',
    rarity: 5,
    cost: 16,
    cards: [1, 1, 2, 2, 3],
    npCard: 2,
    npType: 'aoe',
    atkMax: 11221,
    hpMax: 15150,
    gender: 'female',
    attribute: 'earth',
    traitIds: [2, 300, 303, 201, 2002, 2008],
    icon: 'https://static.atlasacademy.io/JP/Faces/f_1001000.png',
    classIcon: 'https://static.atlasacademy.io/JP/ClassIcons/class3_1.png',
    obtain: 'permanent',
    svtType: 'normal',
    shardFile: 'servants.json',
    ...overrides,
  };
}

function makePanel(overrides: Partial<ServantPanelFilters> = {}): ServantPanelFilters {
  return {
    ...clonePanelFilters(EMPTY_SERVANT_PANEL_FILTERS),
    ...overrides,
  };
}

function makeQuick(overrides: Partial<ServantQuickFilters> = {}): ServantQuickFilters {
  return {
    ...EMPTY_SERVANT_QUICK_FILTERS,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<ChaldeaDataStatus> = {}): ChaldeaDataStatus {
  return {
    phase: 'ready',
    ready: true,
    hasCache: true,
    dataVersion: 20261226,
    updatedUtc: '2026-12-26T00:00:00Z',
    progress: 1,
    completedFiles: 21,
    totalFiles: 21,
    currentFile: '',
    detail: 'Ready',
    error: null,
    mirrorCn: true,
    atlasMirrorCn: true,
    servantCount: 500,
    ceCount: 2800,
    itemCount: 2000,
    mcCount: 28,
    ccCount: 240,
    cacheSizeBytes: 5_000_000,
    ...overrides,
  };
}

function withMockTauriEnv<T>(
  handler: (cmd: string, args?: Record<string, unknown>) => unknown | Promise<unknown>,
  run: () => Promise<T>,
): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  let nextCbId = 1;
  const callbacks = new Map<number, (payload: unknown) => void>();

  const mockWindow: Record<string, unknown> = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === 'plugin:event|listen') {
          return Number(args?.handler ?? 1);
        }
        return handler(cmd, args);
      },
      transformCallback: (cb: (payload: unknown) => void) => {
        const id = nextCbId++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: () => {},
    },
  };

  (globalThis as { window?: unknown }).window = mockWindow;
  useHostReadinessStore.getState().resetForTests({ pathsReady: true });
  useChaldeaDataStore.getState().resetForTests();

  return run().finally(() => {
    useChaldeaDataStore.getState().resetForTests();
    useHostReadinessStore.getState().resetForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
}

// ============================================================================
// 1. Data boundary helpers (wikiHelpers.ts)
// ============================================================================

test('wikiHelpers: npTypeLabel normalizes known values and maps empty/missing/unknown to em-dash', () => {
  assert.equal(npTypeLabel('aoe'), '群体');
  assert.equal(npTypeLabel(' AOE '), '群体');
  assert.equal(npTypeLabel('st'), '单体');
  assert.equal(npTypeLabel('ST'), '单体');
  assert.equal(npTypeLabel('support'), '辅助');
  assert.equal(npTypeLabel(''), '—');
  assert.equal(npTypeLabel('   '), '—');
  assert.equal(npTypeLabel(undefined), '—');
  assert.equal(npTypeLabel(null), '—');
  assert.equal(npTypeLabel('unknown'), '—');
  assert.equal(npTypeLabel('other'), '—');
});

test('wikiHelpers: formatNumericStat preserves 0, formats finite numbers, and returns em-dash for invalid inputs', () => {
  assert.equal(formatNumericStat(0), '0');
  assert.equal(formatNumericStat(12183), (12183).toLocaleString());
  assert.match(formatNumericStat(12183), /^12[^\d]?183$/);
  assert.equal(formatNumericStat(16), '16');
  assert.equal(formatNumericStat(null), '—');
  assert.equal(formatNumericStat(undefined), '—');
  assert.equal(formatNumericStat(Number.NaN), '—');
  assert.equal(formatNumericStat(Number.POSITIVE_INFINITY), '—');
  assert.equal(formatNumericStat(Number.NEGATIVE_INFINITY), '—');
});

test('wikiHelpers: attributeLabel, genderLabel, obtainLabel, and npCardShortLabel handle empty/missing safely', () => {
  assert.equal(attributeLabel('sky'), '天');
  assert.equal(attributeLabel('earth'), '地');
  assert.equal(attributeLabel('human'), '人');
  assert.equal(attributeLabel('star'), '星');
  assert.equal(attributeLabel('beast'), '兽');
  assert.equal(attributeLabel(''), '—');
  assert.equal(attributeLabel('   '), '—');
  assert.equal(attributeLabel(undefined), '—');
  assert.equal(attributeLabel(null), '—');

  assert.equal(genderLabel('male'), '男性');
  assert.equal(genderLabel('female'), '女性');
  assert.equal(genderLabel('unknown'), '无 / 未知');
  assert.equal(genderLabel(''), '—');
  assert.equal(genderLabel('   '), '—');
  assert.equal(genderLabel(undefined), '—');
  assert.equal(genderLabel(null), '—');

  assert.equal(obtainLabel('permanent'), '常驻');
  assert.equal(obtainLabel('limited,storyLocked'), '限定 / 剧情限定');
  assert.equal(obtainLabel(''), '—');
  assert.equal(obtainLabel('   '), '—');
  assert.equal(obtainLabel(' , , '), '—');
  assert.equal(obtainLabel(undefined), '—');
  assert.equal(obtainLabel(null), '—');

  assert.equal(npCardShortLabel(1, 'zh-CN'), '蓝');
  assert.equal(npCardShortLabel(2, 'zh-CN'), '红');
  assert.equal(npCardShortLabel(3, 'zh-CN'), '绿');
  assert.equal(npCardShortLabel(1, 'zh-TW'), '藍');
  assert.equal(npCardShortLabel(2, 'en-US'), 'B');
  assert.equal(npCardShortLabel(3, 'ja-JP'), 'Q');
  assert.equal(npCardShortLabel(0, 'zh-CN'), '—');
});

// ============================================================================
// 2. Servant filtering & sorting (servantListLogic.ts)
// ============================================================================

test('servantListLogic: quick filters single-select, intersection, hidden records, and Beast matchIds', () => {
  const artoria = makeServant({
    id: 100100,
    collectionNo: 2,
    classId: 1,
    className: 'Saber',
    rarity: 5,
    npCard: 2,
  });
  const draco = makeServant({
    id: 3300100,
    collectionNo: 377,
    nameCn: '索多玛之兽／德拉科',
    classId: 33,
    className: 'Beast',
    rarity: 5,
    npCard: 1,
  });
  const beastEresh = makeServant({
    id: 3300200,
    collectionNo: 416,
    nameCn: '太空埃列什基伽勒',
    classId: 38,
    className: 'Beast',
    rarity: 5,
    npCard: 1,
  });
  const unbeastOlga = makeServant({
    id: 3300300,
    collectionNo: 444,
    nameCn: 'U-奥尔加玛丽',
    classId: 40,
    className: 'Unbeast',
    rarity: 5,
    npCard: 2,
  });
  const unnumberedForm = makeServant({
    id: 990001,
    collectionNo: 0,
    classId: 33,
    rarity: 5,
    npCard: 1,
  });
  const enemyOnly = makeServant({
    id: 990002,
    collectionNo: 500,
    classId: 33,
    rarity: 5,
    npCard: 1,
    svtType: 'enemyCollectionDetail',
  });

  const roster = [artoria, draco, beastEresh, unbeastOlga, unnumberedForm, enemyOnly];

  // Unnumbered & enemyCollectionDetail always hidden
  const allValid = filterServants(roster, {
    search: '',
    quick: makeQuick(),
    panel: makePanel(),
  });
  assert.deepEqual(
    allValid.map((s) => s.id),
    [100100, 3300100, 3300200, 3300300],
  );

  // Single-select quick filters individually
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick({ classId: 1 }),
      panel: makePanel(),
    }).map((s) => s.id),
    [100100],
  );
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick({ npCard: 2 }),
      panel: makePanel(),
    }).map((s) => s.id),
    [100100, 3300300],
  );
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick({ rarity: 4 }),
      panel: makePanel(),
    }).map((s) => s.id),
    [],
  );

  // Beast classId 33 matches all Beast/Unbeast matchIds (33, 38, 40, ...)
  const beasts = filterServants(roster, {
    search: '',
    quick: makeQuick({ classId: 33 }),
    panel: makePanel(),
  });
  assert.deepEqual(
    beasts.map((s) => s.id),
    [3300100, 3300200, 3300300],
  );

  // Intersection of Beast class + Arts NP + 5★ rarity
  const artsBeasts = filterServants(roster, {
    search: '',
    quick: makeQuick({ classId: 33, npCard: 1, rarity: 5 }),
    panel: makePanel(),
  });
  assert.deepEqual(
    artsBeasts.map((s) => s.id),
    [3300100, 3300200],
  );

  assert.equal(hasAnyQuickServantFilter(makeQuick()), false);
  assert.equal(hasAnyQuickServantFilter(makeQuick({ classId: 33 })), true);
  assert.equal(hasAnyServantFilter(makeQuick(), makePanel()), false);
  assert.equal(hasAnyServantFilter(makeQuick({ rarity: 5 }), makePanel()), true);
  assert.equal(hasAnyServantFilter(makeQuick(), makePanel({ npTypes: ['aoe'] })), true);
});

test('servantListLogic: panel regular groups OR within group, AND across groups, empty=unlimited, and fallback when traitIds empty', () => {
  const s1 = makeServant({
    id: 1,
    collectionNo: 1,
    npType: 'aoe',
    gender: 'female',
    attribute: 'earth',
    traitIds: [2, 300, 303, 201], // female, lawful, good, earth
  });
  const s2 = makeServant({
    id: 2,
    collectionNo: 2,
    npType: 'st',
    gender: 'male',
    attribute: 'sky',
    traitIds: [1, 301, 304, 200], // male, chaotic, evil, sky
  });
  const s3 = makeServant({
    id: 3,
    collectionNo: 3,
    npType: 'support',
    gender: 'unknown',
    attribute: 'star',
    traitIds: [], // empty traitIds -> triggers gender/attribute string fallback
  });
  const roster = [s1, s2, s3];

  // OR within npTypes
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ npTypes: ['aoe', 'support'] }),
    }).map((s) => s.id),
    [1, 3],
  );

  // OR within genders & attributes, including fallback on empty traitIds
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ genders: [2, 3], attributes: [201, 203] }),
    }).map((s) => s.id),
    [1, 3],
  );

  // AND across all 5 regular groups
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({
        npTypes: ['aoe', 'st'],
        genders: [1, 2],
        policies: [301],
        personalities: [304],
        attributes: [200],
      }),
    }).map((s) => s.id),
    [2],
  );

  // Empty groups = unlimited
  assert.equal(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: EMPTY_SERVANT_PANEL_FILTERS,
    }).length,
    3,
  );
});

test('servantListLogic: special matchers -2008 (EA不特攻) and -303 (善/恶其他)', () => {
  const normalEaWeakGood = makeServant({
    id: 10,
    collectionNo: 10,
    traitIds: [2, 300, 303, 201, 2008], // Good + EA weak
  });
  const starEaImmuneMadness = makeServant({
    id: 11,
    collectionNo: 11,
    traitIds: [1, 301, 306, 203], // Madness (no 303/304/305), no 2008
  });
  const balancedEaImmune = makeServant({
    id: 12,
    collectionNo: 12,
    traitIds: [2, 302, 305, 203], // Balanced (305), no 2008
  });
  const evilEaWeak = makeServant({
    id: 13,
    collectionNo: 13,
    traitIds: [1, 301, 304, 201, 2008], // Evil (304) + EA weak
  });
  const roster = [normalEaWeakGood, starEaImmuneMadness, balancedEaImmune, evilEaWeak];

  // -2008 matches servants WITHOUT trait 2008
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [-2008] }),
    }).map((s) => s.id),
    [11, 12],
  );

  // -2008 inverted matches servants WITH trait 2008
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [-2008], traitInvert: true }),
    }).map((s) => s.id),
    [10, 13],
  );

  // -303 matches servants having NONE of 303 (good), 304 (evil), 305 (balanced)
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ personalities: [-303] }),
    }).map((s) => s.id),
    [11],
  );

  // OR combination: good (303) OR other (-303)
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ personalities: [303, -303] }),
    }).map((s) => s.id),
    [10, 11],
  );
});

test('servantListLogic: otherTraits covers all 4 traitMatchAll x traitInvert combinations and empty-traits invert guard', () => {
  const sBoth = makeServant({ id: 1, collectionNo: 1, traitIds: [2002, 2000] }); // dragon + divine
  const sDragon = makeServant({ id: 2, collectionNo: 2, traitIds: [2002] }); // dragon only
  const sDivine = makeServant({ id: 3, collectionNo: 3, traitIds: [2000] }); // divine only
  const sNeither = makeServant({ id: 4, collectionNo: 4, traitIds: [2009] }); // neither
  const roster = [sBoth, sDragon, sDivine, sNeither];

  // 1) matchAll=false, invert=false -> ANY (dragon OR divine)
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [2002, 2000], traitMatchAll: false, traitInvert: false }),
    }).map((s) => s.id),
    [1, 2, 3],
  );

  // 2) matchAll=true, invert=false -> ALL (dragon AND divine)
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [2002, 2000], traitMatchAll: true, traitInvert: false }),
    }).map((s) => s.id),
    [1],
  );

  // 3) matchAll=false, invert=true -> NOT(dragon OR divine) = has neither
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [2002, 2000], traitMatchAll: false, traitInvert: true }),
    }).map((s) => s.id),
    [4],
  );

  // 4) matchAll=true, invert=true -> NOT(dragon AND divine) = lacks at least one
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [2002, 2000], traitMatchAll: true, traitInvert: true }),
    }).map((s) => s.id),
    [2, 3, 4],
  );

  // Guard: traitInvert=true with EMPTY otherTraits MUST NOT exclude anyone
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [], traitMatchAll: false, traitInvert: true }),
    }).map((s) => s.id),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    filterServants(roster, {
      search: '',
      quick: makeQuick(),
      panel: makePanel({ otherTraits: [], traitMatchAll: true, traitInvert: true }),
    }).map((s) => s.id),
    [1, 2, 3, 4],
  );
});

test('servantListLogic: search matches multi-language names, aliases, community nameCn, collectionNo, and id', () => {
  const artoria = makeServant({
    id: 100100,
    collectionNo: 2,
    nameCn: '阿尔托莉雅·潘德拉贡',
    nameTw: '阿爾托莉雅·潘德拉貢',
    nameJp: 'アルトリア・ペンドラゴン',
    nameEn: 'Altria Pendragon',
    nameKr: '아르토리아 펜드래건',
    aliases: ['呆毛王', 'Saber Blue'],
  });
  const jpOnlyNew = makeServant({
    id: 2800900,
    collectionNo: 430,
    nameCn: 'オベロン・オルタ',
    nameTw: '',
    nameJp: 'オベロン・オルタ',
    nameEn: 'Oberon Alter',
    nameKr: '',
    aliases: [],
  });
  const communityNames = {
    '2800900': { nameCn: '奥伯龙〔Alter〕' },
  };
  const roster = [artoria, jpOnlyNew];

  const searchIds = (q: string) =>
    filterServants(roster, {
      search: q,
      quick: makeQuick(),
      panel: makePanel(),
      communityNames,
    }).map((s) => s.id);

  assert.deepEqual(searchIds('潘德拉贡'), [100100]); // nameCn
  assert.deepEqual(searchIds('阿爾托莉雅'), [100100]); // nameTw
  assert.deepEqual(searchIds('ペンドラゴン'), [100100]); // nameJp
  assert.deepEqual(searchIds('  altria  '), [100100]); // nameEn case/trim
  assert.deepEqual(searchIds('아르토리아'), [100100]); // nameKr
  assert.deepEqual(searchIds('呆毛王'), [100100]); // alias
  assert.deepEqual(searchIds('saber blue'), [100100]); // alias case-insensitive
  assert.deepEqual(searchIds('奥伯龙'), [2800900]); // community nameCn
  assert.deepEqual(searchIds('430'), [2800900]); // collectionNo
  assert.deepEqual(searchIds('100100'), [100100]); // internal id

  // resolveServantDisplayMeta uses community nameCn when official CN is missing/JP-identical
  assert.deepEqual(
    resolveServantDisplayMeta(jpOnlyNew, 'zh-CN', {
      '2800900': { nameCn: '奥伯龙〔Alter〕', modules: ['profile'] },
    }),
    { displayName: '奥伯龙〔Alter〕', showCommunityBadge: true },
  );
  assert.deepEqual(resolveServantDisplayMeta(jpOnlyNew, 'en-US', {}), {
    displayName: 'Oberon Alter',
    showCommunityBadge: false,
  });
});

test('servantListLogic: countActivePanelFilters excludes quick/search and arePanelFiltersEqual is order-insensitive', () => {
  assert.equal(countActivePanelFilters(EMPTY_SERVANT_PANEL_FILTERS), 0);
  // Toggling booleans alone with empty arrays counts as 0 active panel filters
  assert.equal(
    countActivePanelFilters(makePanel({ traitMatchAll: true, traitInvert: true })),
    0,
  );

  const panelA = makePanel({
    npTypes: ['aoe', 'st'],
    genders: [2],
    policies: [300, 301],
    personalities: [-303],
    attributes: [201],
    otherTraits: [2002, 2000],
    traitMatchAll: true,
    traitInvert: false,
  });
  const panelB = makePanel({
    npTypes: ['st', 'aoe', 'aoe'],
    genders: [2],
    policies: [301, 300],
    personalities: [-303],
    attributes: [201],
    otherTraits: [2000, 2002],
    traitMatchAll: true,
    traitInvert: false,
  });

  // 2 + 1 + 2 + 1 + 1 + 2 = 9 (strictly panel-only; quick filters & search are not inputs)
  assert.equal(countActivePanelFilters(panelA), 9);
  assert.equal(arePanelFiltersEqual(panelA, panelB), true);
  assert.equal(arePanelFiltersEqual(panelA, { ...panelB, traitInvert: true }), false);
  assert.equal(arePanelFiltersEqual(panelA, { ...panelB, traitMatchAll: false }), false);
  assert.equal(arePanelFiltersEqual(panelA, { ...panelB, genders: [1, 2] }), false);
});

test('servantListLogic: sortServants breaks ties deterministically by collectionNo and id without mutating input', () => {
  const a = makeServant({ id: 200100, collectionNo: 10, rarity: 5, atkMax: 12000, hpMax: 14000 });
  const b = makeServant({ id: 200200, collectionNo: 25, rarity: 5, atkMax: 12000, hpMax: 14000 });
  const c = makeServant({ id: 200300, collectionNo: 5, rarity: 5, atkMax: 12000, hpMax: 14000 });
  const dSameNo = makeServant({ id: 200050, collectionNo: 10, rarity: 5, atkMax: 12000, hpMax: 14000 });
  const eHigher = makeServant({ id: 200400, collectionNo: 1, rarity: 4, atkMax: 13000, hpMax: 16000 });

  const input = [a, b, c, dSameNo, eHigher];
  const snapshotIds = input.map((s) => s.id);

  // Equal atkMax tie-break (desc): eHigher (13000) first, then collectionNo desc (25, 10[id 200100], 10[id 200050], 5)
  assert.deepEqual(
    sortServants(input, 'atk', true).map((s) => s.id),
    [200400, 200200, 200100, 200050, 200300],
  );
  // Equal atkMax tie-break (asc): collectionNo asc (5, 10[id 200050], 10[id 200100], 25), then eHigher
  assert.deepEqual(
    sortServants(input, 'atk', false).map((s) => s.id),
    [200300, 200050, 200100, 200200, 200400],
  );

  // Equal hpMax tie-break (desc)
  assert.deepEqual(
    sortServants(input, 'hp', true).map((s) => s.id),
    [200400, 200200, 200100, 200050, 200300],
  );

  // Equal rarity tie-break (desc): 5★ tied -> 25, 10(200100), 10(200050), 5; then 4★ (1)
  assert.deepEqual(
    sortServants(input, 'rarity', true).map((s) => s.id),
    [200200, 200100, 200050, 200300, 200400],
  );

  // filterAndSortServants combines both cleanly
  assert.deepEqual(
    filterAndSortServants(input, {
      search: '',
      quick: makeQuick({ rarity: 5 }),
      panel: makePanel(),
      sortKey: 'no',
      sortDesc: false,
    }).map((s) => s.id),
    [200300, 200050, 200100, 200200],
  );

  // Input array was never mutated
  assert.deepEqual(
    input.map((s) => s.id),
    snapshotIds,
  );
});

test('servantListLogic: buildAdvancedTraitTransfer converts groups, -2008/-303, matchAll/invert and reports all omitted filters', () => {
  // Empty state -> null expr, empty omitted
  const empty = buildAdvancedTraitTransfer({
    search: '   ',
    quick: makeQuick(),
    panel: makePanel(),
  });
  assert.equal(empty.expr, null);
  assert.deepEqual(empty.omitted, []);

  // Rich transfer with all special matchers + all 5 non-transferable omitted conditions
  const panel = makePanel({
    npTypes: ['aoe', 'st'],
    genders: [2],
    personalities: [-303],
    attributes: [200, 201],
    otherTraits: [2002, -2008],
    traitMatchAll: true,
    traitInvert: true,
  });
  const res = buildAdvancedTraitTransfer({
    search: '阿尔托莉雅',
    quick: makeQuick({ classId: 33, rarity: 5, npCard: 1 }),
    panel,
  });

  assert.ok(res.expr && res.expr.kind === 'group' && res.expr.op === 'and');
  assert.deepEqual(
    res.omitted.map((o) => o.key),
    ['search', 'class', 'rarity', 'npCard', 'npType'],
  );
  assert.equal(res.omitted[0].value, '阿尔托莉雅');
  assert.equal(res.omitted[1].value, 'Beast');
  assert.equal(res.omitted[2].value, '5★');
  assert.equal(res.omitted[3].value, '蓝宝具');
  assert.equal(res.omitted[4].value, '群体 / 单体');

  // Verify single inverted otherTrait still produces a negated group, and Buster/Quick npCard omitted labels
  const singleInv = buildAdvancedTraitTransfer({
    search: '',
    quick: makeQuick({ npCard: 2 }),
    panel: makePanel({ otherTraits: [2002], traitInvert: true }),
  });
  assert.deepEqual(singleInv.expr, {
    kind: 'group',
    op: 'or',
    negated: true,
    children: [{ kind: 'term', traitId: 2002, name: '龙', negated: false }],
  });
  assert.equal(singleInv.omitted[0]?.value, '红宝具');

  const quickCardOmitted = buildAdvancedTraitTransfer({
    search: '',
    quick: makeQuick({ npCard: 3 }),
    panel: makePanel(),
  });
  assert.equal(quickCardOmitted.omitted[0]?.value, '绿宝具');

  // Verify semantic equivalence between transferred TraitExprNode and filterServants!
  const testCases: number[][] = [
    [2, 200, 2002], // female, sky, no 303/304/305, dragon & !2008 -> matches both otherTraits -> INVERTED => false
    [2, 200, 2002, 2008], // female, sky, no 303/304/305, dragon & 2008 -> fails -2008 -> INVERTED => true
    [2, 201, 2008], // female, earth, no 303/304/305, neither -> INVERTED => true
    [2, 200, 303, 2008], // has 303 (good) -> fails -303 => false
    [1, 200, 2008], // male -> fails gender => false
    [2, 202, 2008], // human -> fails attribute => false
  ];
  for (const traitIds of testCases) {
    const svt = makeServant({ id: 777, collectionNo: 777, npType: 'aoe', traitIds });
    const panelOnly = { ...panel, npTypes: [] };
    const expectedByList =
      filterServants([svt], { search: '', quick: makeQuick(), panel: panelOnly }).length === 1;
    const actualByExpr = evaluateTraitExpr(res.expr, new Set(traitIds));
    assert.equal(
      actualByExpr,
      expectedByList,
      `Transferred expr diverged from filterServants for traits [${traitIds.join(',')}]`,
    );
  }
});

test('servantListLogic: buildAppliedPanelSummary preserves matchAll/invert semantics and removePanelFilterChip removes cleanly', () => {
  const panel = makePanel({
    npTypes: ['aoe', 'support'],
    genders: [2],
    policies: [300],
    personalities: [-303],
    attributes: [201],
    otherTraits: [2002, 2000],
    traitMatchAll: true,
    traitInvert: true,
  });

  const summary = buildAppliedPanelSummary(panel);
  assert.equal(summary.chips.length, 6);
  assert.equal(summary.chips[0].label, '宝具：群体');
  assert.equal(summary.chips[1].label, '宝具：辅助');
  assert.ok(summary.otherTraitsGroup);
  assert.equal(summary.otherTraitsGroup.matchAll, true);
  assert.equal(summary.otherTraitsGroup.inverted, true);
  assert.equal(summary.otherTraitsGroup.modeLabel, '排除特性（同时满足）');
  assert.equal(summary.otherTraitsGroup.items.length, 2);
  assert.equal(summary.totalCount, 8);

  // Verify all 4 modeLabel variants
  assert.equal(
    buildAppliedPanelSummary(makePanel({ otherTraits: [2002], traitMatchAll: false, traitInvert: false }))
      .otherTraitsGroup?.modeLabel,
    '特性（任一）',
  );
  assert.equal(
    buildAppliedPanelSummary(makePanel({ otherTraits: [2002], traitMatchAll: true, traitInvert: false }))
      .otherTraitsGroup?.modeLabel,
    '特性（同时满足）',
  );
  assert.equal(
    buildAppliedPanelSummary(makePanel({ otherTraits: [2002], traitMatchAll: false, traitInvert: true }))
      .otherTraitsGroup?.modeLabel,
    '排除特性（任一）',
  );

  // Remove regular chips across all groups immutably
  const afterNp = removePanelFilterChip(panel, { group: 'npType', value: 'aoe' });
  assert.deepEqual(afterNp.npTypes, ['support']);
  assert.deepEqual(panel.npTypes, ['aoe', 'support']); // original untouched
  assert.deepEqual(removePanelFilterChip(panel, { group: 'gender', value: 2 }).genders, []);
  assert.deepEqual(removePanelFilterChip(panel, { group: 'policy', value: 300 }).policies, []);
  assert.deepEqual(
    removePanelFilterChip(panel, { group: 'personality', value: -303 }).personalities,
    [],
  );
  assert.deepEqual(removePanelFilterChip(panel, { group: 'attribute', value: 201 }).attributes, []);

  // Remove one of two otherTraits -> keeps traitMatchAll & traitInvert
  const afterOneTrait = removePanelFilterChip(afterNp, { group: 'otherTrait', value: 2002 });
  assert.deepEqual(afterOneTrait.otherTraits, [2000]);
  assert.equal(afterOneTrait.traitMatchAll, true);
  assert.equal(afterOneTrait.traitInvert, true);

  // Remove the last otherTrait -> resets traitMatchAll & traitInvert back to false
  const afterLastTrait = removePanelFilterChip(afterOneTrait, { group: 'otherTrait', value: 2000 });
  assert.deepEqual(afterLastTrait.otherTraits, []);
  assert.equal(afterLastTrait.traitMatchAll, false);
  assert.equal(afterLastTrait.traitInvert, false);
  assert.equal(buildAppliedPanelSummary(afterLastTrait).otherTraitsGroup, null);
});

// ============================================================================
// 3. Store error & retry recovery (chaldeaDataStore.ts)
// ============================================================================

test('chaldeaDataStore: sectionErrors records refreshIndex/ensureSection failures, clears on retry success, and resets on resetForTests', async () => {
  let failCore = true;
  let failCe = true;
  let failItems = true;

  await withMockTauriEnv(
    (cmd, args) => {
      if (cmd === 'chaldea_data_status') return makeStatus();
      if (cmd === 'chaldea_get_wiki_section') {
        const sec = String(args?.section ?? '') as WikiIndexSection;
        if (sec === 'core') {
          if (failCore) throw new Error('core disk read failed');
          return {
            dataVersion: 20261226,
            updatedUtc: '2026-12-26T00:00:00Z',
            servants: [makeServant()],
            traitCatalog: [],
            classNames: { '1': 'Saber' },
          };
        }
        if (sec === 'craftEssences') {
          if (failCe) throw new Error('craftEssences section corrupted');
          return {
            dataVersion: 20261226,
            craftEssences: [
              {
                id: 9400010,
                collectionNo: 34,
                nameCn: '万华镜',
                nameJp: 'カレイドスコープ',
                nameEn: 'Kaleidoscope',
                aliases: [],
                rarity: 5,
                cost: 12,
                atkMax: 2000,
                hpMax: 0,
                icon: null,
                equipFace: null,
                category: 'normal',
                bondSvtId: null,
                skillBrief: 'NP80%',
                shardFile: 'craftEssences.json',
              },
            ],
          };
        }
        if (sec === 'items') {
          if (failItems) throw new Error('items section unavailable');
          return { dataVersion: 20261226, items: [] };
        }
      }
      if (cmd === 'chaldea_clear_cache') {
        return makeStatus({ ready: false, hasCache: false, dataVersion: 0 });
      }
      if (cmd === 'chaldea_get_wiki_index') {
        return null;
      }
      return undefined;
    },
    async () => {
      // 1. Initial refreshIndex failure records sectionErrors.core
      const failedIdx = await useChaldeaDataStore.getState().refreshIndex();
      assert.equal(failedIdx, null);
      let st = useChaldeaDataStore.getState();
      assert.equal(st.sectionErrors.core, 'core disk read failed');
      assert.equal(st.loadingSections.core, false);
      assert.equal(st.loadedSections.core, false);

      // 2. Retry refreshIndex succeeds -> clears sectionErrors.core
      failCore = false;
      const okIdx = await useChaldeaDataStore.getState().refreshIndex();
      assert.ok(okIdx);
      st = useChaldeaDataStore.getState();
      assert.equal(st.sectionErrors.core, null);
      assert.equal(st.loadedSections.core, true);
      assert.equal(st.wikiIndex?.servants.length, 1);

      // 3. ensureSection('craftEssences') fails -> records sectionErrors.craftEssences without losing core
      await useChaldeaDataStore.getState().ensureSection('craftEssences');
      st = useChaldeaDataStore.getState();
      assert.equal(st.sectionErrors.craftEssences, 'craftEssences section corrupted');
      assert.equal(st.loadingSections.craftEssences, false);
      assert.equal(st.loadedSections.craftEssences, false);
      assert.equal(st.loadedSections.core, true);
      assert.equal(st.sectionErrors.core, null);

      // 4. Retry ensureSection('craftEssences') succeeds -> clears error and merges payload
      failCe = false;
      await useChaldeaDataStore.getState().ensureSection('craftEssences');
      st = useChaldeaDataStore.getState();
      assert.equal(st.sectionErrors.craftEssences, null);
      assert.equal(st.loadedSections.craftEssences, true);
      assert.equal(st.wikiIndex?.craftEssences.length, 1);

      // 5. Trigger items error -> clearCache resets sectionErrors; trigger again -> resetForTests resets all
      await useChaldeaDataStore.getState().ensureSection('items');
      assert.equal(useChaldeaDataStore.getState().sectionErrors.items, 'items section unavailable');

      await useChaldeaDataStore.getState().clearCache();
      assert.deepEqual(useChaldeaDataStore.getState().sectionErrors, {
        core: null,
        craftEssences: null,
        items: null,
        misc: null,
        enemies: null,
      });

      await useChaldeaDataStore.getState().ensureSection('items');
      assert.equal(useChaldeaDataStore.getState().sectionErrors.items, 'items section unavailable');

      useChaldeaDataStore.getState().resetForTests();
      assert.deepEqual(useChaldeaDataStore.getState().sectionErrors, {
        core: null,
        craftEssences: null,
        items: null,
        misc: null,
        enemies: null,
      });
    },
  );
});

// ============================================================================
// 4. Desktop table tiering & SSR (ServantDesktopTable.tsx)
// ============================================================================

test('ServantDesktopTable: resolveServantTableTier classifies all 5 responsive width tiers accurately', () => {
  const { resolveServantTableTier } = ServantDesktopTableMod;

  assert.equal(resolveServantTableTier(1440), 'ultra');
  assert.equal(resolveServantTableTier(1220), 'ultra');
  assert.equal(resolveServantTableTier(1219), 'wide');
  assert.equal(resolveServantTableTier(1080), 'wide');
  assert.equal(resolveServantTableTier(1079), 'standard');
  assert.equal(resolveServantTableTier(1040), 'standard');
  assert.equal(resolveServantTableTier(800), 'standard');
  assert.equal(resolveServantTableTier(799), 'compact');
  assert.equal(resolveServantTableTier(600), 'compact');
  assert.equal(resolveServantTableTier(599), 'narrow');
  assert.equal(resolveServantTableTier(390), 'narrow');
  assert.equal(resolveServantTableTier(0), 'narrow');
});

test('ServantDesktopTable: SSR render preserves zero values, shows em-dash for missing fields, sets aria-sort/item-key/community-badge, and avoids hardcoded neutral colors', () => {
  const { ServantDesktopTable } = ServantDesktopTableMod;

  // Angra-like servant with 0 rarity, 0 cost, 0 atk/hp, missing npType & attribute
  const zeroServant = makeServant({
    id: 1100300,
    collectionNo: 107,
    nameCn: '安哥拉曼纽',
    nameJp: 'アンリマユ',
    nameEn: 'Angra Mainyu',
    classId: 11,
    className: 'Avenger',
    rarity: 0,
    cost: 0,
    npCard: 1,
    npType: '',
    atkMax: 0,
    hpMax: 0,
    attribute: '',
    gender: '',
    obtain: '',
  });
  const communityServant = makeServant({
    id: 2800900,
    collectionNo: 430,
    nameCn: 'オベロン・オルタ',
    nameJp: 'オベロン・オルタ',
    nameEn: 'Oberon Alter',
    rarity: 5,
    cost: 16,
    npCard: 2,
    npType: 'aoe',
    atkMax: 12183,
    hpMax: 13800,
    attribute: 'earth',
  });

  const htmlDesc = renderToStaticMarkup(
    React.createElement(ServantDesktopTable, {
      servants: [zeroServant, communityServant],
      displayLang: 'zh-CN',
      communityEntries: {
        '2800900': { nameCn: '奥伯龙〔Alter〕', modules: ['profile'] },
      },
      sortKey: 'atk',
      sortDesc: true,
      onSortColumn: () => {},
      onOpenServant: () => {},
    }),
  );

  // Zero values preserved (0★, 0 ATK, 0 HP); wide/ultra cost column uses formatNumericStat(s.cost) which preserves 0
  assert.match(htmlDesc, />0★</);
  assert.ok(
    (htmlDesc.match(/>0</g) ?? []).length >= 2,
    'expected both 0 ATK and 0 HP cells to render literal 0',
  );
  assert.equal(formatNumericStat(zeroServant.cost), '0');

  // Missing npType & attribute fall back cleanly to '—'
  assert.match(htmlDesc, /蓝 · —/);
  assert.match(htmlDesc, /title="—"/);

  // Unknown npCard + missing npType collapses to single '—' (never '— · —')
  const unknownNpHtml = renderToStaticMarkup(
    React.createElement(ServantDesktopTable, {
      servants: [makeServant({ id: 9001, collectionNo: 901, npCard: 0, npType: '', attribute: '' })],
      displayLang: 'zh-CN',
      sortKey: 'no',
      sortDesc: false,
      onSortColumn: () => {},
      onOpenServant: () => {},
    }),
  );
  assert.doesNotMatch(unknownNpHtml, /— · —/);
  assert.match(unknownNpHtml, />—</);

  // aria-sort attributes on active & inactive sortable columns
  assert.match(htmlDesc, /role="columnheader"\s+aria-sort="descending"[^>]*>[\s\S]*?servant-table-sort-atk/);
  assert.match(htmlDesc, /role="columnheader"\s+aria-sort="none"[^>]*>[\s\S]*?servant-table-sort-no/);
  assert.match(htmlDesc, /role="columnheader"\s+aria-sort="none"[^>]*>[\s\S]*?servant-table-sort-rarity/);
  assert.match(htmlDesc, /role="columnheader"\s+aria-sort="none"[^>]*>[\s\S]*?servant-table-sort-hp/);

  // Ascending sort reflects aria-sort="ascending"
  const htmlAsc = renderToStaticMarkup(
    React.createElement(ServantDesktopTable, {
      servants: [zeroServant],
      displayLang: 'zh-CN',
      sortKey: 'no',
      sortDesc: false,
      onSortColumn: () => {},
      onOpenServant: () => {},
    }),
  );
  assert.match(htmlAsc, /role="columnheader"\s+aria-sort="ascending"[^>]*>[\s\S]*?servant-table-sort-no/);

  // Scroll/focus anchor data attributes & community badge testid
  assert.match(htmlDesc, /data-wiki-item-key="servant:1100300"/);
  assert.match(htmlDesc, /data-wiki-item-key="servant:2800900"/);
  assert.match(htmlDesc, /data-testid="wiki-servant-row-1100300"/);
  assert.match(htmlDesc, /data-testid="wiki-servant-community-badge-2800900"/);
  assert.match(htmlDesc, /奥伯龙〔Alter〕/);

  // Zero hardcoded neutral colors in both rendered SSR output and component source,
  // and COST column uses formatNumericStat(s.cost) to preserve 0 cost.
  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  const desktopTableSrc = readFileSync(resolve(fgaaDir, 'chaldea/ServantDesktopTable.tsx'), 'utf8');
  assert.match(desktopTableSrc, /formatNumericStat\(s\.cost\)/);
  assert.doesNotMatch(desktopTableSrc, forbiddenColorPattern);
  assert.doesNotMatch(htmlDesc, forbiddenColorPattern);
});

// ============================================================================
// 5. Servant Detail TOC builder & scrollspy (ServantDetailToc.tsx)
// ============================================================================

test('ServantDetailToc: buildServantTocGroups omits empty groups, formats skill slots, tracks combat form changes, and marks expandable sections', () => {
  const { buildServantTocGroups, ServantTocRail } = ServantDetailTocMod;

  // 1. Minimal input omits empty combat & materials groups (zero dead links)
  const minimal = buildServantTocGroups({
    hasNpOrBattlePoints: false,
    skills: [],
    hasClassPassivesOrFixed: false,
    hasUnrepresentedOverwritePassives: false,
    hasAppendSkills: false,
    hasMainExtraPassives: false,
    hasEventExtraPassives: false,
    hasTotalMaterials: false,
    hasAscensionMaterials: false,
    hasSkillMaterials: false,
    hasAppendMaterials: false,
    hasBondCe: false,
    hasTraits: false,
    hasAliases: false,
  });
  assert.deepEqual(
    minimal.map((g) => g.id),
    ['overview', 'profile'],
  );
  assert.deepEqual(
    minimal[1].items.map((i) => ({ id: i.id, expandable: i.expandable })),
    [
      { id: 'profile:lore', expandable: 'lore' },
      { id: 'profile:voices', expandable: 'voices' },
    ],
  );

  // 2. Full input includes all 4 groups, formatted skill slots, and exact expandable markers
  const full = buildServantTocGroups({
    hasNpOrBattlePoints: true,
    skills: [
      { slot: 1, name: '领袖气质 B' },
      { slot: 2, name: '  魔力放出 A  ' },
      { slot: 3, name: '   ' },
    ],
    hasClassPassivesOrFixed: true,
    hasUnrepresentedOverwritePassives: true,
    hasAppendSkills: true,
    hasMainExtraPassives: true,
    hasEventExtraPassives: true,
    hasTotalMaterials: true,
    hasAscensionMaterials: true,
    hasSkillMaterials: true,
    hasAppendMaterials: true,
    hasBondCe: true,
    hasTraits: true,
    hasAliases: true,
  });

  assert.deepEqual(
    full.map((g) => g.id),
    ['overview', 'combat', 'materials', 'profile'],
  );

  const combatGroup = full.find((g) => g.id === 'combat')!;
  assert.deepEqual(
    combatGroup.items.map((i) => ({ id: i.id, label: i.label, expandable: i.expandable })),
    [
      { id: 'combat:np', label: '宝具', expandable: undefined },
      { id: 'combat:skill:1', label: '技能 1 · 领袖气质 B', expandable: undefined },
      { id: 'combat:skill:2', label: '技能 2 · 魔力放出 A', expandable: undefined },
      { id: 'combat:skill:3', label: '技能 3', expandable: undefined },
      { id: 'combat:passives', label: '职阶技能', expandable: undefined },
      {
        id: 'combat:overwrite-passives',
        label: '形态 / 灵衣覆盖被动',
        expandable: 'overwritePassives',
      },
      { id: 'combat:append', label: '附加技能', expandable: undefined },
      {
        id: 'combat:extra-passives-main',
        label: '主线 / 特殊被动',
        expandable: 'extraPassivesMain',
      },
      {
        id: 'combat:extra-passives-event',
        label: '活动 / 历史加成被动',
        expandable: 'extraPassivesEvent',
      },
    ],
  );

  const materialsGroup = full.find((g) => g.id === 'materials')!;
  assert.deepEqual(
    materialsGroup.items.map((i) => i.id),
    ['materials:total', 'materials:ascension', 'materials:skill', 'materials:append'],
  );
  assert.ok(materialsGroup.items.every((i) => i.expandable === undefined));

  const profileGroup = full.find((g) => g.id === 'profile')!;
  assert.deepEqual(
    profileGroup.items.map((i) => ({ id: i.id, expandable: i.expandable })),
    [
      { id: 'profile:bond-ce', expandable: undefined },
      { id: 'profile:traits', expandable: undefined },
      { id: 'profile:aliases', expandable: undefined },
      { id: 'profile:lore', expandable: 'lore' },
      { id: 'profile:voices', expandable: 'voices' },
    ],
  );

  // 3. Dynamic update when combat form changes (e.g., Form A -> Form B)
  const formA = buildServantTocGroups({
    hasNpOrBattlePoints: true,
    skills: [
      { slot: 1, name: '龙之心 B' },
      { slot: 2, name: '光之境界 A' },
      { slot: 3, name: '射干玉之夜 EX' },
    ],
    hasClassPassivesOrFixed: true,
    hasUnrepresentedOverwritePassives: false,
    hasAppendSkills: true,
    hasMainExtraPassives: false,
    hasEventExtraPassives: false,
    hasTotalMaterials: true,
    hasAscensionMaterials: false,
    hasSkillMaterials: false,
    hasAppendMaterials: false,
    hasBondCe: false,
    hasTraits: true,
    hasAliases: false,
  });
  const formB = buildServantTocGroups({
    hasNpOrBattlePoints: true,
    skills: [
      { slot: 1, name: '龙之心 B' },
      { slot: 2, name: '无垢的鼓动 EX' },
      { slot: 3, name: '星之吐息 A' },
    ],
    hasClassPassivesOrFixed: true,
    hasUnrepresentedOverwritePassives: true,
    hasAppendSkills: true,
    hasMainExtraPassives: false,
    hasEventExtraPassives: false,
    hasTotalMaterials: true,
    hasAscensionMaterials: false,
    hasSkillMaterials: false,
    hasAppendMaterials: false,
    hasBondCe: false,
    hasTraits: true,
    hasAliases: false,
  });

  const formACombat = formA.find((g) => g.id === 'combat')!.items;
  const formBCombat = formB.find((g) => g.id === 'combat')!.items;
  assert.equal(formACombat.find((i) => i.id === 'combat:skill:3')?.label, '技能 3 · 射干玉之夜 EX');
  assert.equal(formBCombat.find((i) => i.id === 'combat:skill:3')?.label, '技能 3 · 星之吐息 A');
  assert.equal(formACombat.some((i) => i.id === 'combat:overwrite-passives'), false);
  assert.equal(formBCombat.some((i) => i.id === 'combat:overwrite-passives'), true);

  // 4. SSR check for ServantTocRail renders active tab expanded & marks aria-current="location"
  const railHtml = renderToStaticMarkup(
    React.createElement(ServantTocRail, {
      groups: full,
      activeTab: 'combat',
      activeAnchorId: 'combat:skill:2',
      onSelect: () => {},
    }),
  );
  assert.match(railHtml, /data-testid="wiki-servant-toc-rail"/);
  assert.match(railHtml, /data-testid="wiki-toc-group-toggle-combat"[^>]*aria-expanded="true"/);
  assert.match(railHtml, /data-testid="wiki-toc-group-toggle-materials"[^>]*aria-expanded="false"/);
  assert.match(railHtml, /data-testid="wiki-toc-item-combat:skill:2"[^>]*aria-current="location"/);
  assert.match(railHtml, /技能 2 · 魔力放出 A/);
});

test('ServantDetailToc: computeActiveTocAnchor handles top, mid-scroll threshold, and bottom-of-scroll short last section', () => {
  const { computeActiveTocAnchor } = ServantDetailTocMod;

  const anchors = [
    { id: 'combat:np', top: 360 },
    { id: 'combat:skill:1', top: 700 },
    { id: 'combat:skill:2', top: 1050 },
    { id: 'combat:append', top: 1480 }, // short section near bottom
  ];

  // Empty anchors -> overview
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 500,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors: [],
    }),
    'overview',
  );

  // Above tabsAnchorTop - 40 -> 'overview'
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 0,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'overview',
  );
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 279,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'overview',
  );

  // Crossing tabsAnchorTop - 40 enters first anchor
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 280,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'combat:np',
  );

  // Mid-scroll exact threshold: scrollTop + stickyOffset(56) + 16 = 700 -> scrollTop = 628 activates skill:1
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 627,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'combat:np',
  );
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 628,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'combat:skill:1',
  );

  // Mid-scroll deeper -> skill:2
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 980,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'combat:skill:2',
  );

  // Bottom of scroll (scrollTop + clientHeight >= scrollHeight - 12) activates last short section
  // even though 990 + 56 + 16 = 1062 < 1480!
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 990,
      clientHeight: 600,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'combat:append',
  );

  // Non-scrollable container (scrollHeight <= clientHeight) must NOT prematurely jump to last section
  assert.equal(
    computeActiveTocAnchor({
      scrollTop: 300,
      clientHeight: 1800,
      scrollHeight: 1600,
      tabsAnchorTop: 320,
      stickyOffset: 56,
      anchors,
    }),
    'combat:np',
  );
});
