import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ATLAS_ASSET_CN,
  ATLAS_ASSET_GLOBAL,
  resolveAtlasAssetUrl,
  resolveAtlasAssetUrls,
} from '../../src/fgaa/chaldea/atlasAssetUrl.ts';
import {
  FgoAssetImage,
  preloadFgoAssets,
  resetFgoAssetCacheForTest,
} from '../../src/fgaa/FgoAssetImage.tsx';
import {
  useChaldeaDataStore,
  type ChaldeaDataStatus,
  type WikiCeSummary,
  type WikiCommandCodeSummary,
  type WikiEnemySummary,
  type WikiIndexPayload,
  type WikiIndexSection,
  type WikiItemSummary,
  type WikiMysticCodeSummary,
  type WikiServantSummary,
  type WikiTraitCatalogEntry,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';
import { useHostReadinessStore } from '../../src/fgaa/hostReadinessStore.ts';

function makeStatus(overrides: Partial<ChaldeaDataStatus> = {}): ChaldeaDataStatus {
  return {
    phase: 'ready',
    ready: true,
    hasCache: true,
    dataVersion: 20261223,
    updatedUtc: '2026-12-23T00:00:00Z',
    progress: 1,
    completedFiles: 21,
    totalFiles: 21,
    currentFile: '',
    detail: 'Ready',
    error: null,
    mirrorCn: true,
    atlasMirrorCn: true,
    servantCount: 493,
    ceCount: 2757,
    itemCount: 2006,
    mcCount: 28,
    ccCount: 239,
    cacheSizeBytes: 5_000_000,
    ...overrides,
  };
}

const SAMPLE_SERVANT: WikiServantSummary = {
  id: 100100,
  collectionNo: 2,
  nameCn: '阿尔托莉雅·潘德拉贡',
  nameJp: 'アルトリア・ペンドラゴン',
  nameEn: 'Altria Pendragon',
  aliases: ['呆毛王'],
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
  traitIds: [2002],
  icon: `${ATLAS_ASSET_GLOBAL}JP/Faces/f_1001000.png`,
  classIcon: `${ATLAS_ASSET_GLOBAL}JP/ClassIcons/class3_1.png`,
  obtain: '圣晶石召唤',
  svtType: 'normal',
  shardFile: 'servants.json',
};

const SAMPLE_TRAIT: WikiTraitCatalogEntry = {
  id: 2002,
  name: '龙',
  category: 'trait',
  servantCount: 42,
  enemyCount: 15,
};

const SAMPLE_CE: WikiCeSummary = {
  id: 9400010,
  collectionNo: 34,
  nameCn: '万华镜',
  nameJp: 'カレイドスコープ',
  nameEn: 'Kaleidoscope',
  aliases: ['宝石翁'],
  rarity: 5,
  cost: 12,
  atkMax: 2000,
  hpMax: 0,
  icon: `${ATLAS_ASSET_GLOBAL}JP/EquipFaces/f_9400010.png`,
  equipFace: `${ATLAS_ASSET_GLOBAL}JP/EquipFaces/f_9400010.png`,
  category: 'normal',
  bondSvtId: null,
  skillBrief: 'NP80%',
  shardFile: 'craftEssences.json',
};

const SAMPLE_ITEM: WikiItemSummary = {
  id: 6501,
  nameCn: '英雄之证',
  nameJp: '英雄の証',
  nameEn: "Proof of Hero",
  aliases: [],
  rarity: 1,
  itemType: 'tdLvUp',
  category: 'bronze',
  icon: `${ATLAS_ASSET_GLOBAL}JP/Items/6501.png`,
  detail: 'Material',
  priority: 1,
};

const SAMPLE_MC: WikiMysticCodeSummary = {
  id: 1,
  nameCn: '迦勒底战斗服',
  nameJp: 'カルデア戦闘服',
  nameEn: 'Chaldea Combat Uniform',
  aliases: ['换人服'],
  icon: `${ATLAS_ASSET_GLOBAL}JP/MasterEquip/equip00001.png`,
  masterFaceMale: null,
  masterFaceFemale: null,
  skillNames: ['全体强化', '甘德', '换人'],
};

const SAMPLE_CC: WikiCommandCodeSummary = {
  id: 840001,
  collectionNo: 1,
  nameCn: '幸运的野兽',
  nameJp: '幸運の獣',
  nameEn: 'Lucky Beast',
  aliases: [],
  rarity: 3,
  icon: `${ATLAS_ASSET_GLOBAL}JP/CommandCodes/c_840001.png`,
  skillBrief: 'HP+200',
};

const SAMPLE_ENEMY: WikiEnemySummary = {
  id: 990001,
  nameCn: '双足飞龙',
  nameJp: 'ワイバーン',
  nameEn: 'Wyvern',
  classId: 4,
  className: 'Rider',
  rarity: 1,
  attribute: 'earth',
  gender: 'unknown',
  svtType: 'enemy',
  traitIds: [2002],
  icon: `${ATLAS_ASSET_GLOBAL}JP/Faces/f_9900010.png`,
  classIcon: `${ATLAS_ASSET_GLOBAL}JP/ClassIcons/class1_4.png`,
};

function makeSectionPayloads(dataVersion = 20261223): Record<WikiIndexSection, Record<string, unknown>> {
  return {
    core: {
      schemaVersion: 8,
      dataVersion,
      updatedUtc: '2026-12-23T00:00:00Z',
      servants: [SAMPLE_SERVANT],
      traitCatalog: [SAMPLE_TRAIT],
      classNames: { '1': 'Saber' },
    },
    craftEssences: {
      dataVersion,
      craftEssences: [SAMPLE_CE],
    },
    items: {
      dataVersion,
      items: [SAMPLE_ITEM],
    },
    misc: {
      dataVersion,
      mysticCodes: [SAMPLE_MC],
      commandCodes: [SAMPLE_CC],
    },
    enemies: {
      dataVersion,
      enemies: [SAMPLE_ENEMY],
    },
  };
}

function makeLegacyFullIndex(dataVersion = 20261223): WikiIndexPayload {
  return {
    dataVersion,
    updatedUtc: '2026-12-23T00:00:00Z',
    atlasMirrorCn: true,
    servants: [SAMPLE_SERVANT],
    traitCatalog: [SAMPLE_TRAIT],
    craftEssences: [SAMPLE_CE],
    items: [SAMPLE_ITEM],
    mysticCodes: [SAMPLE_MC],
    commandCodes: [SAMPLE_CC],
    enemies: [SAMPLE_ENEMY],
    classNames: { '1': 'Saber' },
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

test('resolveAtlasAssetUrl rewrites Atlas URLs bidirectionally and leaves non-Atlas or empty URLs intact', () => {
  assert.equal(ATLAS_ASSET_GLOBAL, 'https://static.atlasacademy.io/');
  assert.equal(ATLAS_ASSET_CN, 'https://static.atlas.chaldea.center/');

  const globalFace = 'https://static.atlasacademy.io/JP/Faces/f_1001000.png';
  const cnFace = 'https://static.atlas.chaldea.center/JP/Faces/f_1001000.png';

  // Global -> CN and idempotent when already CN
  assert.equal(resolveAtlasAssetUrl(globalFace, true), cnFace);
  assert.equal(resolveAtlasAssetUrl(cnFace, true), cnFace);

  // CN -> Global and idempotent when already Global
  assert.equal(resolveAtlasAssetUrl(globalFace, false), globalFace);
  assert.equal(resolveAtlasAssetUrl(cnFace, false), globalFace);

  // Exact origin without trailing slash
  assert.equal(
    resolveAtlasAssetUrl('https://static.atlasacademy.io', true),
    'https://static.atlas.chaldea.center',
  );
  assert.equal(
    resolveAtlasAssetUrl('https://static.atlas.chaldea.center', false),
    'https://static.atlasacademy.io',
  );

  // Non-Atlas URLs untouched
  assert.equal(resolveAtlasAssetUrl('/fgo-cards/card_icon_arts.png', true), '/fgo-cards/card_icon_arts.png');
  assert.equal(resolveAtlasAssetUrl('/fgo-cards/card_icon_arts.png', false), '/fgo-cards/card_icon_arts.png');
  assert.equal(resolveAtlasAssetUrl('https://example.com/a.png', true), 'https://example.com/a.png');
  assert.equal(resolveAtlasAssetUrl('data:image/png;base64,AAA', true), 'data:image/png;base64,AAA');

  // Null / undefined / blank
  assert.equal(resolveAtlasAssetUrl(null, true), null);
  assert.equal(resolveAtlasAssetUrl(undefined, false), null);
  assert.equal(resolveAtlasAssetUrl('', true), null);
  assert.equal(resolveAtlasAssetUrl('   ', false), null);

  // Batch helper
  assert.deepEqual(resolveAtlasAssetUrls([globalFace, null, '/local.png'], true), [
    cnFace,
    null,
    '/local.png',
  ]);
});

test('FgoAssetImage and preloadFgoAssets rewrite canonical Atlas URLs via store status.atlasMirrorCn', () => {
  const canonicalUrl = 'https://static.atlasacademy.io/JP/Faces/f_1001000.png';
  const prevImage = (globalThis as { Image?: unknown }).Image;
  const loadedSrcs: string[] = [];
  class MockImage {
    decoding = '';
    onerror: (() => void) | null = null;
    set src(value: string) {
      loadedSrcs.push(value);
    }
  }
  (globalThis as { Image?: unknown }).Image = MockImage;

  resetFgoAssetCacheForTest();
  useChaldeaDataStore.getState().resetForTests({
    status: makeStatus({ atlasMirrorCn: true }),
  });

  try {
    // FgoAssetImage resolves canonical global URL via store's atlasMirrorCn (default true -> CN mirror)
    const cnHtml = renderToStaticMarkup(
      React.createElement(FgoAssetImage, { src: canonicalUrl, alt: 'Artoria' }),
    );
    assert.ok(
      cnHtml.includes('https://static.atlas.chaldea.center/JP/Faces/f_1001000.png'),
      `expected CN mirror URL in HTML, got: ${cnHtml}`,
    );

    // preloadFgoAssets dynamically follows live status.atlasMirrorCn toggles
    preloadFgoAssets([canonicalUrl]);
    assert.deepEqual(loadedSrcs, ['https://static.atlas.chaldea.center/JP/Faces/f_1001000.png']);

    useChaldeaDataStore.setState({
      status: makeStatus({ atlasMirrorCn: false }),
    });
    preloadFgoAssets([canonicalUrl]);
    assert.deepEqual(loadedSrcs, [
      'https://static.atlas.chaldea.center/JP/Faces/f_1001000.png',
      'https://static.atlasacademy.io/JP/Faces/f_1001000.png',
    ]);
  } finally {
    if (prevImage === undefined) {
      delete (globalThis as { Image?: unknown }).Image;
    } else {
      (globalThis as { Image?: unknown }).Image = prevImage;
    }
    resetFgoAssetCacheForTest();
    useChaldeaDataStore.getState().resetForTests();
  }
});

test('initAtAppBoot loads ONLY core section and lazily merges craftEssences/items/misc/enemies on demand', async () => {
  const sections = makeSectionPayloads(20261223);
  const sectionCalls: string[] = [];
  let legacyIndexCalls = 0;

  await withMockTauriEnv(
    (cmd, args) => {
      if (cmd === 'chaldea_data_status') return makeStatus({ dataVersion: 20261223 });
      if (cmd === 'chaldea_get_wiki_section') {
        const sec = String(args?.section ?? '') as WikiIndexSection;
        sectionCalls.push(sec);
        return sections[sec];
      }
      if (cmd === 'chaldea_get_wiki_index') {
        legacyIndexCalls += 1;
        return makeLegacyFullIndex(20261223);
      }
      return undefined;
    },
    async () => {
      await useChaldeaDataStore.getState().initAtAppBoot();

      assert.deepEqual(sectionCalls, ['core']);
      assert.equal(legacyIndexCalls, 0);

      let st = useChaldeaDataStore.getState();
      assert.equal(st.bootGateActive, false);
      assert.equal(st.wikiIndex?.dataVersion, 20261223);
      assert.equal(st.wikiIndex?.servants.length, 1);
      assert.equal(st.wikiIndex?.traitCatalog?.length, 1);
      assert.equal(st.wikiIndex?.classNames['1'], 'Saber');
      assert.deepEqual(st.wikiIndex?.craftEssences, []);
      assert.deepEqual(st.wikiIndex?.items, []);
      assert.deepEqual(st.wikiIndex?.mysticCodes, []);
      assert.deepEqual(st.wikiIndex?.commandCodes, []);
      assert.deepEqual(st.wikiIndex?.enemies, []);
      assert.deepEqual(st.loadedSections, {
        core: true,
        craftEssences: false,
        items: false,
        misc: false,
        enemies: false,
      });

      // Load craftEssences on demand
      await useChaldeaDataStore.getState().ensureSection('craftEssences');
      st = useChaldeaDataStore.getState();
      assert.deepEqual(sectionCalls, ['core', 'craftEssences']);
      assert.equal(st.wikiIndex?.servants.length, 1, 'core servants must remain intact');
      assert.equal(st.wikiIndex?.craftEssences.length, 1);
      assert.equal(st.loadedSections.craftEssences, true);
      assert.equal(st.loadedSections.items, false);

      // Idempotent repeat call makes 0 extra IPC calls
      await useChaldeaDataStore.getState().ensureSection('craftEssences');
      assert.deepEqual(sectionCalls, ['core', 'craftEssences']);

      // Load remaining sections on demand
      await Promise.all([
        useChaldeaDataStore.getState().ensureSection('items'),
        useChaldeaDataStore.getState().ensureSection('misc'),
        useChaldeaDataStore.getState().ensureSection('enemies'),
      ]);

      st = useChaldeaDataStore.getState();
      assert.equal(st.wikiIndex?.servants.length, 1);
      assert.equal(st.wikiIndex?.craftEssences.length, 1);
      assert.equal(st.wikiIndex?.items.length, 1);
      assert.equal(st.wikiIndex?.mysticCodes.length, 1);
      assert.equal(st.wikiIndex?.commandCodes.length, 1);
      assert.equal(st.wikiIndex?.enemies?.length, 1);
      assert.deepEqual(st.loadedSections, {
        core: true,
        craftEssences: true,
        items: true,
        misc: true,
        enemies: true,
      });
    },
  );
});

test('concurrent ensureSection(craftEssences) deduplicates to a single IPC call and tracks loadingSections', async () => {
  const sections = makeSectionPayloads(20261223);
  let ceCalls = 0;
  let resolveCe!: (val: unknown) => void;

  await withMockTauriEnv(
    (cmd, args) => {
      if (cmd === 'chaldea_data_status') return makeStatus({ dataVersion: 20261223 });
      if (cmd === 'chaldea_get_wiki_section') {
        const sec = String(args?.section ?? '') as WikiIndexSection;
        if (sec === 'craftEssences') {
          ceCalls += 1;
          return new Promise((resolve) => {
            resolveCe = resolve;
          });
        }
        return sections[sec];
      }
      return undefined;
    },
    async () => {
      await useChaldeaDataStore.getState().refreshIndex();

      const p1 = useChaldeaDataStore.getState().ensureSection('craftEssences');
      const p2 = useChaldeaDataStore.getState().ensureSection('craftEssences');
      const p3 = useChaldeaDataStore.getState().ensureSection('craftEssences');

      await new Promise((r) => setTimeout(r, 10));
      assert.equal(ceCalls, 1, 'concurrent ensureSection must deduplicate to 1 IPC call');
      assert.equal(useChaldeaDataStore.getState().loadingSections.craftEssences, true);
      assert.equal(useChaldeaDataStore.getState().loadedSections.craftEssences, false);

      resolveCe(sections.craftEssences);
      await Promise.all([p1, p2, p3]);

      const st = useChaldeaDataStore.getState();
      assert.equal(ceCalls, 1);
      assert.equal(st.loadingSections.craftEssences, false);
      assert.equal(st.loadedSections.craftEssences, true);
      assert.equal(st.wikiIndex?.craftEssences.length, 1);
    },
  );
});

test('chaldea_get_wiki_section decodes JSON objects, ArrayBuffer, and Uint8Array payloads cleanly', async () => {
  const sections = makeSectionPayloads(20261224);
  const encoder = new TextEncoder();

  await withMockTauriEnv(
    (cmd, args) => {
      if (cmd === 'chaldea_get_wiki_section') {
        const sec = String(args?.section ?? '') as WikiIndexSection;
        if (sec === 'core') {
          // Parsed JSON object (InvokeResponseBody::Json)
          return sections.core;
        }
        if (sec === 'craftEssences') {
          // Raw ArrayBuffer (InvokeResponseBody::Raw)
          const bytes = encoder.encode(JSON.stringify(sections.craftEssences));
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
        if (sec === 'enemies') {
          // Uint8Array view with non-zero byteOffset
          const jsonBytes = encoder.encode(JSON.stringify(sections.enemies));
          const padded = new Uint8Array(jsonBytes.length + 4);
          padded.set(jsonBytes, 2);
          return padded.subarray(2, 2 + jsonBytes.length);
        }
        return sections[sec];
      }
      return undefined;
    },
    async () => {
      await useChaldeaDataStore.getState().refreshIndex();
      await useChaldeaDataStore.getState().ensureSection('craftEssences');
      await useChaldeaDataStore.getState().ensureSection('enemies');

      const st = useChaldeaDataStore.getState();
      assert.equal(st.wikiIndex?.dataVersion, 20261224);
      assert.equal(st.wikiIndex?.servants[0]?.id, SAMPLE_SERVANT.id);
      assert.equal(st.wikiIndex?.craftEssences[0]?.id, SAMPLE_CE.id);
      assert.equal(st.wikiIndex?.enemies?.[0]?.id, SAMPLE_ENEMY.id);
      assert.equal(st.loadedSections.core, true);
      assert.equal(st.loadedSections.craftEssences, true);
      assert.equal(st.loadedSections.enemies, true);
    },
  );
});

test('legacy mocks without chaldea_get_wiki_section fall back seamlessly to chaldea_get_wiki_index', async () => {
  // Case 1: Mock returns undefined for unknown commands (same pattern as chaldeaBootDownload.test.ts)
  let legacyCalls = 0;
  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'chaldea_get_wiki_index') {
        legacyCalls += 1;
        return makeLegacyFullIndex(20261225);
      }
      return undefined;
    },
    async () => {
      await useChaldeaDataStore.getState().refreshIndex();
      const st = useChaldeaDataStore.getState();
      assert.equal(legacyCalls, 1);
      assert.equal(st.wikiIndex?.dataVersion, 20261225);
      assert.equal(st.wikiIndex?.craftEssences.length, 1);
      assert.deepEqual(st.loadedSections, {
        core: true,
        craftEssences: true,
        items: true,
        misc: true,
        enemies: true,
      });

      // Subsequent ensureSection calls should be no-ops since legacy full index populated everything
      await useChaldeaDataStore.getState().ensureSection('craftEssences');
      await useChaldeaDataStore.getState().ensureSection('enemies');
      assert.equal(legacyCalls, 1);
    },
  );

  // Case 2: Mock throws unknown command error for chaldea_get_wiki_section
  legacyCalls = 0;
  await withMockTauriEnv(
    (cmd) => {
      if (cmd === 'chaldea_get_wiki_section') {
        throw new Error('Command chaldea_get_wiki_section not found');
      }
      if (cmd === 'chaldea_get_wiki_index') {
        legacyCalls += 1;
        return makeLegacyFullIndex(20261226);
      }
      return undefined;
    },
    async () => {
      await useChaldeaDataStore.getState().refreshIndex();
      const st = useChaldeaDataStore.getState();
      assert.equal(legacyCalls, 1);
      assert.equal(st.wikiIndex?.dataVersion, 20261226);
      assert.equal(st.loadedSections.items, true);
    },
  );
});

test('refreshIndex / dataVersion update resets loadedSections and discards stale in-flight section loads', async () => {
  let version = 1;
  let resolveStaleItems!: (val: unknown) => void;

  await withMockTauriEnv(
    (cmd, args) => {
      if (cmd === 'chaldea_get_wiki_section') {
        const sec = String(args?.section ?? '') as WikiIndexSection;
        if (sec === 'items' && version === 1) {
          return new Promise((resolve) => {
            resolveStaleItems = resolve;
          });
        }
        return makeSectionPayloads(version)[sec];
      }
      return undefined;
    },
    async () => {
      await useChaldeaDataStore.getState().refreshIndex();
      await useChaldeaDataStore.getState().ensureSection('craftEssences');
      assert.equal(useChaldeaDataStore.getState().loadedSections.craftEssences, true);

      // Kick off an in-flight items load on v1, then advance dataVersion to v2 via refreshIndex()
      const staleItemsPromise = useChaldeaDataStore.getState().ensureSection('items');
      await new Promise((r) => setTimeout(r, 10));

      version = 2;
      await useChaldeaDataStore.getState().refreshIndex();

      // Resolve the old v1 items request late — it must be discarded by generation guard!
      resolveStaleItems(makeSectionPayloads(1).items);
      await staleItemsPromise;

      const st = useChaldeaDataStore.getState();
      assert.equal(st.wikiIndex?.dataVersion, 2);
      assert.deepEqual(st.wikiIndex?.craftEssences, []);
      assert.deepEqual(st.wikiIndex?.items, []);
      assert.deepEqual(st.loadedSections, {
        core: true,
        craftEssences: false,
        items: false,
        misc: false,
        enemies: false,
      });
    },
  );
});

test('Web HTTP mode fetches /api/chaldea/index/:section and falls back to /api/chaldea/index on 404', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = (globalThis as { window?: unknown }).window;
  delete (globalThis as { window?: unknown }).window;
  useChaldeaDataStore.getState().resetForTests();

  const requestedUrls: string[] = [];
  const sections = makeSectionPayloads(20261227);

  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === '/api/chaldea/index/core') {
        return new Response(JSON.stringify(sections.core), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/chaldea/index/misc') {
        return new Response(JSON.stringify(sections.misc), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    await useChaldeaDataStore.getState().refreshIndex();
    await useChaldeaDataStore.getState().ensureSection('misc');

    assert.deepEqual(requestedUrls, ['/api/chaldea/index/core', '/api/chaldea/index/misc']);
    const st = useChaldeaDataStore.getState();
    assert.equal(st.wikiIndex?.dataVersion, 20261227);
    assert.equal(st.wikiIndex?.mysticCodes.length, 1);
    assert.equal(st.wikiIndex?.commandCodes.length, 1);
    assert.equal(st.loadedSections.core, true);
    assert.equal(st.loadedSections.misc, true);
    assert.equal(st.loadedSections.items, false);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow !== undefined) {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
    useChaldeaDataStore.getState().resetForTests();
  }
});
