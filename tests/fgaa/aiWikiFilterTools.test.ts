import assert from 'node:assert/strict';
import test from 'node:test';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime';
import { parseFgaaDeepLink } from '../../src/fgaa/ai/fgaaDeepLinks';
import type { ProfileScope } from '../../src/fgaa/ai/types';
import type { WikiIndexProvider } from '../../src/fgaa/ai/wikiFilterTools';
import type {
  WikiIndexPayload,
  WikiIndexSection,
} from '../../src/fgaa/chaldea/chaldeaDataStore';
import {
  hydrateTraitExprNames,
  parseTraitExprCompact,
  serializeTraitExprCompact,
} from '../../src/fgaa/chaldea/wikiTraitExpr';
import { useShellNavigationStore } from '../../src/fgaa/shellNavigationStore';

const SCOPE: ProfileScope = { profileId: 'wiki-filter-test', region: 'CN' };

function createFixtureWikiIndex(): WikiIndexPayload {
  return {
    dataVersion: 20261227,
    updatedUtc: '2026-12-27T00:00:00Z',
    atlasMirrorCn: true,
    classNames: {
      '1': 'Saber',
      '2': 'Archer',
      '5': 'Caster',
      '7': 'Berserker',
      '23': 'Moon Cancer',
      '33': 'Beast',
      '40': 'UnBeast',
    },
    traitCatalog: [
      { id: 1, name: '男性', category: 'gender', servantCount: 150, enemyCount: 40 },
      { id: 2, name: '女性', category: 'gender', servantCount: 220, enemyCount: 35 },
      { id: 200, name: '天', category: 'attribute', servantCount: 90, enemyCount: 20 },
      { id: 201, name: '地', category: 'attribute', servantCount: 130, enemyCount: 80 },
      { id: 202, name: '人', category: 'attribute', servantCount: 120, enemyCount: 60 },
      { id: 203, name: '星', category: 'attribute', servantCount: 18, enemyCount: 5 },
      { id: 300, name: '秩序', category: 'alignment', servantCount: 120, enemyCount: 10 },
      { id: 301, name: '混沌', category: 'alignment', servantCount: 110, enemyCount: 15 },
      { id: 303, name: '善', category: 'alignment', servantCount: 140, enemyCount: 10 },
      { id: 304, name: '恶', category: 'alignment', servantCount: 90, enemyCount: 25 },
      { id: 305, name: '中庸', category: 'alignment', servantCount: 80, enemyCount: 10 },
      { id: 2000, name: '神性', category: 'trait', servantCount: 85, enemyCount: 30 },
      { id: 2002, name: '龙', category: 'trait', servantCount: 32, enemyCount: 24 },
      { id: 2007, name: '阿尔托莉雅脸', category: 'trait', servantCount: 20, enemyCount: 2 },
      { id: 2008, name: '从者(EA特攻)', category: 'trait', servantCount: 380, enemyCount: 0 },
      { id: 2019, name: '魔性', category: 'trait', servantCount: 45, enemyCount: 95 },
      { id: 2039, name: '水边', category: 'field', servantCount: 14, enemyCount: 0 },
      { id: 2040, name: '阳光照射', category: 'field', servantCount: 16, enemyCount: 0 },
      { id: 2795, name: '圆桌骑士', category: 'trait', servantCount: 16, enemyCount: 3 },
      { id: 2797, name: '神灵', category: 'trait', servantCount: 22, enemyCount: 5 },
    ],
    servants: [
      {
        id: 100100,
        collectionNo: 2,
        nameCn: '阿尔托莉雅·潘德拉贡',
        nameJp: 'アルトリア・ペンドラゴン',
        nameEn: 'Altria Pendragon',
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
        traitIds: [2, 201, 300, 303, 2002, 2007, 2008, 2795],
        fieldCreateIds: [],
        fieldEffectIds: [],
        icon: null,
        classIcon: null,
        obtain: 'permanent',
        svtType: 'normal',
        shardFile: 's1.json',
      },
      {
        id: 704300,
        collectionNo: 355,
        nameCn: '伊吹童子',
        nameJp: '伊吹童子',
        nameEn: 'Ibuki-Douji',
        aliases: ['水伊吹', '泳装伊吹'],
        classId: 7,
        className: 'Berserker',
        rarity: 5,
        cost: 16,
        cards: [1, 1, 2, 2, 3],
        npCard: 1,
        npType: 'aoe',
        atkMax: 12700,
        hpMax: 13200,
        gender: 'female',
        attribute: 'earth',
        traitIds: [2, 201, 301, 303, 2000, 2002, 2008, 2019, 2797],
        fieldCreateIds: [],
        fieldEffectIds: [2039],
        icon: null,
        classIcon: null,
        obtain: 'limited',
        svtType: 'normal',
        shardFile: 's7.json',
      },
      {
        id: 205400,
        collectionNo: 425,
        nameCn: '幼体／提亚马特',
        nameJp: 'ラーヴァ／ティアマト',
        nameEn: 'Larva/Tiamat',
        aliases: ['水提妈'],
        classId: 2,
        className: 'Archer',
        rarity: 5,
        cost: 16,
        cards: [1, 1, 2, 2, 3],
        npCard: 3,
        npType: 'aoe',
        atkMax: 12100,
        hpMax: 14100,
        gender: 'female',
        attribute: 'earth',
        traitIds: [2, 201, 301, 304, 2000, 2002, 2008],
        fieldCreateIds: [2039],
        fieldEffectIds: [],
        icon: null,
        classIcon: null,
        obtain: 'limited',
        svtType: 'normal',
        shardFile: 's2.json',
      },
      {
        id: 4000100,
        collectionNo: 450,
        nameCn: 'Ｕ－奥尔加玛丽',
        nameJp: 'U-オルガマリー',
        nameEn: 'U-Olga Marie',
        aliases: ['所长'],
        classId: 40,
        className: 'UnBeast',
        rarity: 5,
        cost: 16,
        cards: [1, 2, 2, 2, 3],
        npCard: 2,
        npType: 'aoe',
        atkMax: 13500,
        hpMax: 14800,
        gender: 'female',
        attribute: 'star',
        // EA immune (no 2008) & personality "other" (no 303/304/305)
        traitIds: [2, 203, 301],
        fieldCreateIds: [2040],
        fieldEffectIds: [2040],
        icon: null,
        classIcon: null,
        obtain: 'limited',
        svtType: 'normal',
        shardFile: 's40.json',
      },
      {
        id: 504500,
        collectionNo: 284,
        nameCn: '阿尔托莉雅·卡斯特',
        nameJp: 'アルトリア・キャスター',
        nameEn: 'Altria Caster',
        aliases: ['C呆', '术呆'],
        classId: 5,
        className: 'Caster',
        rarity: 5,
        cost: 16,
        cards: [1, 1, 1, 2, 3],
        npCard: 1,
        npType: 'support',
        atkMax: 10546,
        hpMax: 14506,
        gender: 'female',
        attribute: 'star',
        traitIds: [2, 203, 302, 303, 2007],
        fieldCreateIds: [],
        fieldEffectIds: [],
        icon: null,
        classIcon: null,
        obtain: 'limited',
        svtType: 'normal',
        shardFile: 's5.json',
      },
      // Unplayable enemy record (collectionNo === 0) must be excluded from servant filter
      {
        id: 990001,
        collectionNo: 0,
        nameCn: '剧情敌方从者',
        nameJp: '敵サーヴァント',
        nameEn: 'Story Enemy',
        aliases: [],
        classId: 1,
        className: 'Saber',
        rarity: 5,
        cost: 16,
        cards: [1, 1, 2, 2, 3],
        npCard: 2,
        npType: 'aoe',
        atkMax: 9999,
        hpMax: 9999,
        gender: 'female',
        attribute: 'earth',
        traitIds: [2, 2002],
        icon: null,
        classIcon: null,
        obtain: 'unplayable',
        svtType: 'enemyCollectionDetail',
        shardFile: 'e.json',
      },
    ],
    enemies: [
      ...Array.from({ length: 22 }, (_, i) => ({
        id: 900100 + i,
        nameCn: i === 0 ? '邪龙法夫纳' : i === 1 ? '魔神柱佛劳洛斯' : `测试敌人 ${i}`,
        nameJp: i === 0 ? 'ファヴニール' : `エネミー${i}`,
        nameEn: i === 0 ? 'Fafnir' : `Enemy ${i}`,
        classId: i === 0 ? 4 : 7,
        className: i === 0 ? 'Rider' : 'Berserker',
        rarity: 5,
        attribute: i === 0 ? 'earth' : 'sky',
        gender: 'unknown',
        svtType: 'enemy',
        traitIds:
          i === 0
            ? [201, 2002, 2019]
            : i === 1
              ? [200, 2000, 2019]
              : [201],
        icon: null,
        classIcon: null,
      })),
    ],
    craftEssences: [
      {
        id: 48,
        collectionNo: 48,
        nameCn: '黑之圣杯',
        nameJp: '黒の聖杯',
        nameEn: 'The Black Grail',
        aliases: ['黑杯'],
        rarity: 5,
        cost: 12,
        atkMax: 2400,
        hpMax: 0,
        icon: null,
        equipFace: null,
        category: 'normal',
        bondSvtId: null,
        skillBrief: '自身的宝具威力提升60%(80%)＆每回合HP减少500【负面效果】',
        shardFile: 'ce1.json',
      },
      {
        id: 34,
        collectionNo: 34,
        nameCn: '万华镜',
        nameJp: 'カレイドスコープ',
        nameEn: 'Kaleidoscope',
        aliases: ['宝石翁'],
        rarity: 5,
        cost: 12,
        atkMax: 2000,
        hpMax: 0,
        icon: null,
        equipFace: null,
        category: 'normal',
        bondSvtId: null,
        skillBrief: '自身以NP已达80%(100%)的状态开始战斗',
        shardFile: 'ce1.json',
      },
      {
        id: 9001,
        collectionNo: 901,
        nameCn: '阿尔托莉雅的羁绊礼装',
        nameJp: '絆礼装',
        nameEn: 'Bond CE',
        aliases: [],
        rarity: 4,
        cost: 9,
        atkMax: 100,
        hpMax: 100,
        icon: null,
        equipFace: null,
        category: 'bond',
        bondSvtId: 100100,
        skillBrief: '仅限阿尔托莉雅装备时，己方全体攻击力提升15%',
        shardFile: 'ce2.json',
      },
    ],
    items: [
      {
        id: 6503,
        nameCn: '凶骨',
        nameJp: '凶骨',
        nameEn: 'Evil Bone',
        aliases: ['骨头'],
        rarity: 1,
        itemType: 'tdLvUp',
        category: 'material',
        icon: null,
        detail: '散发着不祥气息的枯骨。',
        priority: 10,
      },
      {
        id: 6505,
        nameCn: '世界树之种',
        nameJp: '世界樹の種',
        nameEn: 'Seed of Yggdrasil',
        aliases: ['种子'],
        rarity: 2,
        itemType: 'tdLvUp',
        category: 'material',
        icon: null,
        detail: '银色世界树果实。',
        priority: 20,
      },
      {
        id: 7999,
        nameCn: '传承结晶',
        nameJp: '伝承結晶',
        nameEn: 'Crystallized Lore',
        aliases: ['结晶'],
        rarity: 5,
        itemType: 'tdLvUp',
        category: 'special',
        icon: null,
        detail: '技能升至10级所需。',
        priority: 5,
      },
    ],
    mysticCodes: [
      {
        id: 100,
        nameCn: '决战用迦勒底制服',
        nameJp: '決戦用カルデア制服',
        nameEn: 'Decisive Battle Chaldea Uniform',
        aliases: ['决战服'],
        icon: null,
        masterFaceMale: null,
        masterFaceFemale: null,
        skillNames: ['决战强化', '全体强化', '换人'],
      },
    ],
    commandCodes: [
      {
        id: 80001,
        collectionNo: 1,
        nameCn: '八叶之镜',
        nameJp: '八葉の鏡',
        nameEn: 'Eight-Leaf Mirror',
        aliases: [],
        rarity: 5,
        icon: null,
        skillBrief: '刻印指令卡解除1个强化无效与弱体状态，并赋予弱体无效',
      },
    ],
  };
}

function createFixtureRuntime() {
  const index = createFixtureWikiIndex();
  const requestedSections: WikiIndexSection[][] = [];
  const wikiIndexProvider: WikiIndexProvider = {
    ensureWikiIndex: async (sections) => {
      requestedSections.push([...sections]);
      return { index, status: 'ok' };
    },
  };
  const rt = createFgaaAiRuntime({ wikiIndexProvider });
  return { rt, requestedSections };
}

test('createFgaaAiRuntime registers wiki.traits and wiki.filter with clean discoveryIntegrity and MCP eligibility', async () => {
  const { rt } = createFixtureRuntime();
  assert.equal(
    rt.discoveryIntegrity.ok,
    true,
    `discoveryIntegrity failed: ${JSON.stringify(rt.discoveryIntegrity)}`,
  );
  const names = rt.orchestrator.registry.listNames();
  assert.ok(names.includes('wiki.traits'), 'wiki.traits must be registered');
  assert.ok(names.includes('wiki.filter'), 'wiki.filter must be registered');

  const chatDefault = rt.orchestrator.registry.deriveDefaultGrantedTools('chat');
  assert.ok(chatDefault.includes('wiki.traits'));
  assert.ok(chatDefault.includes('wiki.filter'));

  // External MCP gateway allows authorizing read-only wiki filter tools
  rt.mcpGateway.setEnabled(true);
  rt.mcpGateway.authorizeClient({
    clientId: 'mcp-wiki-reader',
    label: 'Wiki Reader',
    scope: SCOPE,
    requestedTools: ['wiki.traits', 'wiki.filter'],
  });
  const mcpRes = await rt.mcpGateway.callTool('mcp-wiki-reader', 'wiki.traits', {
    category: 'field',
  });
  assert.equal(mcpRes.status, 'ok');
  const mcpData = mcpRes.data as { traits: Array<{ id: number; name: string }> };
  assert.deepEqual(
    mcpData.traits.map((t) => t.id).sort((a, b) => a - b),
    [2039, 2040],
  );
});

test('wiki.traits filters by category, keyword, and Mooncell shortcuts', async () => {
  const { rt } = createFixtureRuntime();
  const ctx = {
    scope: SCOPE,
    sessionScope: 'chat' as const,
    artifacts: rt.orchestrator.artifacts,
    allowedTools: new Set(rt.orchestrator.registry.listNames()),
  };

  const res = await rt.orchestrator.registry.invoke(
    'wiki.traits',
    { query: '龙', category: 'trait' },
    ctx,
  );
  assert.equal(res.status, 'ok');
  const data = res.data as {
    traits: Array<{ id: number; name: string; servantCount: number }>;
    mooncellShortcuts?: Array<{ traitId: number; key: string }>;
  };
  assert.equal(data.traits[0]?.id, 2002);
  assert.equal(data.traits[0]?.name, '龙');
  assert.ok(data.mooncellShortcuts?.some((s) => s.traitId === 2002));
});

test('wiki.filter supports multi-dimensional servant filtering, Mooncell special traits, Beast class expansion, boolean traitExpr, fieldRole, and ownedOnly', async () => {
  const { rt } = createFixtureRuntime();
  const ctx = {
    scope: SCOPE,
    sessionScope: 'chat' as const,
    artifacts: rt.orchestrator.artifacts,
    allowedTools: new Set(rt.orchestrator.registry.listNames()),
  };

  // 1. Multi-dimensional filter: 5★ female AoE servants with 龙 AND 神性, sorted by ATK desc
  const dragonDivine = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    {
      target: 'servant',
      rarities: [5],
      genders: ['female'],
      npTypes: ['aoe'],
      traits: ['龙', '神性'],
      traitMode: 'all',
      sortBy: 'atk',
      sortDir: 'desc',
    },
    ctx,
  );
  assert.equal(dragonDivine.status, 'ok');
  const ddData = dragonDivine.data as {
    total: number;
    appliedFormula: string;
    wikiDeepLink: string;
    items: Array<{ id: number; name: string; atkMax: number }>;
  };
  assert.equal(ddData.total, 2);
  assert.deepEqual(
    ddData.items.map((i) => i.id),
    [704300, 205400],
  );
  assert.ok(ddData.wikiDeepLink.startsWith('fgaa://page/chaldea/traits?'));
  assert.ok(parseFgaaDeepLink(ddData.wikiDeepLink)?.type === 'page');

  // 2. Beast class expansion (UnBeast classId=40 matched by class "Beast") + EA不特攻 (-2008) + personality other (-303)
  const beastEaImmune = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    {
      target: 'servant',
      classes: ['Beast'],
      personalities: ['other'],
      traits: ['EA不特攻'],
    },
    ctx,
  );
  assert.equal(beastEaImmune.status, 'ok');
  const beastData = beastEaImmune.data as { items: Array<{ id: number }> };
  assert.deepEqual(
    beastData.items.map((i) => i.id),
    [4000100],
  );

  // 3. Nested boolean traitExpr: (圆桌骑士 OR 魔性) AND NOT 阿尔托莉雅脸
  const boolExprRes = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    {
      target: 'servant',
      traitExpr: {
        kind: 'group',
        op: 'and',
        children: [
          {
            kind: 'group',
            op: 'or',
            children: [
              { kind: 'term', trait: '圆桌骑士' },
              { kind: 'term', trait: '魔性' },
            ],
          },
          { kind: 'term', trait: '阿尔托莉雅脸', negated: true },
        ],
      },
    },
    ctx,
  );
  assert.equal(boolExprRes.status, 'ok');
  const boolData = boolExprRes.data as { items: Array<{ id: number }> };
  assert.deepEqual(
    boolData.items.map((i) => i.id),
    [704300],
  );

  // 4. Field trait with fieldRole ('all' vs 'create' vs 'effect')
  const watersideCreate = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    {
      target: 'servant',
      traits: ['水边'],
      fieldRole: 'create',
    },
    ctx,
  );
  assert.equal(watersideCreate.status, 'ok');
  const wcData = watersideCreate.data as {
    fieldRoleBreakdown: { all: number; create: number; effect: number };
    items: Array<{ id: number; fieldCreate?: string[] }>;
  };
  assert.deepEqual(wcData.fieldRoleBreakdown, { all: 2, create: 1, effect: 1 });
  assert.deepEqual(
    wcData.items.map((i) => i.id),
    [205400],
  );
  assert.deepEqual(wcData.items[0]?.fieldCreate, ['水边']);

  const watersideEffect = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    {
      target: 'servant',
      traits: ['水边'],
      fieldRole: 'effect',
    },
    ctx,
  );
  assert.deepEqual(
    (watersideEffect.data as { items: Array<{ id: number }> }).items.map((i) => i.id),
    [704300],
  );

  // 5. Owned-only intersection against AccountSnapshot (honest missingFields before import, exact intersection after import)
  const emptyOwned = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'servant', rarities: [5], ownedOnly: true },
    ctx,
  );
  assert.equal(emptyOwned.status, 'incomplete');
  assert.ok(emptyOwned.missingFields?.includes('account:servants'));

  rt.snapshotStore.mergePartialScan(SCOPE, {
    scanBatchId: 'batch-svt-1',
    observedAt: '2026-12-27T00:00:00Z',
    source: 'manual_entry',
    servants: [
      {
        instanceId: 'svt-ibuki-1',
        servantId: 704300,
        name: '伊吹童子',
        level: 90,
        ascension: 4,
        npLevel: 2,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        fouAtk: 1000,
        fouHp: 1000,
        meta: {
          source: 'manual_entry',
          observedAt: '2026-12-27T00:00:00Z',
          confidence: 1,
        },
      },
    ],
  });

  const ownedDragon = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'servant', traits: ['龙'], ownedOnly: true },
    ctx,
  );
  assert.equal(ownedDragon.status, 'ok');
  assert.deepEqual(
    (ownedDragon.data as { items: Array<{ id: number; owned?: boolean }> }).items.map((i) => ({
      id: i.id,
      owned: i.owned,
    })),
    [{ id: 704300, owned: true }],
  );

  // 6. Unresolved trait name fails cleanly without guessing
  const unknownTrait = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'servant', traits: ['完全不存在的神秘特性'] },
    ctx,
  );
  assert.equal(unknownTrait.status, 'incomplete');
  assert.ok(unknownTrait.suggestedNext?.includes('wiki.traits'));
});

test('wiki.filter supports enemies, craftEssences (with effectQuery/ownedOnly/requireMlb), items, mysticCodes, and commandCodes', async () => {
  const { rt, requestedSections } = createFixtureRuntime();
  const ctx = {
    scope: SCOPE,
    sessionScope: 'chat' as const,
    artifacts: rt.orchestrator.artifacts,
    allowedTools: new Set(rt.orchestrator.registry.listNames()),
  };

  // Enemy boolean trait query lazily requests 'enemies' section
  const enemyRes = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    {
      target: 'enemy',
      traitExpr: {
        op: 'and',
        children: [{ trait: '魔性' }, { trait: '龙' }],
      },
    },
    ctx,
  );
  assert.equal(enemyRes.status, 'ok');
  assert.ok(requestedSections.some((secs) => secs.includes('enemies')));
  assert.deepEqual(
    (enemyRes.data as { items: Array<{ id: number }> }).items.map((e) => e.id),
    [900100],
  );

  // Craft Essence filter by effectQuery & ownedOnly + requireMlb
  const ceEffectRes = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    {
      target: 'craftEssence',
      rarities: [5],
      ceCategories: ['normal'],
      effectQuery: '宝具威力 提升',
    },
    ctx,
  );
  assert.equal(ceEffectRes.status, 'ok');
  assert.deepEqual(
    (ceEffectRes.data as { items: Array<{ id: number }> }).items.map((c) => c.id),
    [48],
  );

  const bondCeRes = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'craftEssence', ceCategories: ['bond'], bondServantId: 100100 },
    ctx,
  );
  assert.deepEqual(
    (bondCeRes.data as { items: Array<{ id: number }> }).items.map((c) => c.id),
    [9001],
  );

  rt.snapshotStore.mergePartialScan(SCOPE, {
    scanBatchId: 'batch-ce-1',
    observedAt: '2026-12-27T00:00:00Z',
    source: 'manual_entry',
    craftEssences: [
      {
        instanceId: 'ce-bg',
        ceId: 48,
        name: '黑之圣杯',
        count: 1,
        level: 100,
        mlb: true,
        meta: {
          source: 'manual_entry',
          observedAt: '2026-12-27T00:00:00Z',
          confidence: 1,
        },
      },
      {
        instanceId: 'ce-kscope',
        ceId: 34,
        name: '万华镜',
        count: 2,
        level: 20,
        mlb: false,
        meta: {
          source: 'manual_entry',
          observedAt: '2026-12-27T00:00:00Z',
          confidence: 1,
        },
      },
    ],
  });
  const ownedMlbCe = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'craftEssence', ownedOnly: true, requireMlb: true },
    ctx,
  );
  assert.equal(ownedMlbCe.status, 'ok');
  assert.deepEqual(
    (ownedMlbCe.data as { items: Array<{ id: number }> }).items.map((c) => c.id),
    [48],
  );

  // Item filter
  const itemRes = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'item', itemCategories: ['material'], rarities: [2] },
    ctx,
  );
  assert.equal(itemRes.status, 'ok');
  assert.deepEqual(
    (itemRes.data as { items: Array<{ id: number }> }).items.map((i) => i.id),
    [6505],
  );

  // Mystic Code & Command Code
  const mcRes = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'mysticCode', effectQuery: '换人' },
    ctx,
  );
  assert.deepEqual(
    (mcRes.data as { items: Array<{ id: number }> }).items.map((m) => m.id),
    [100],
  );

  const ccRes = await rt.orchestrator.registry.invoke(
    'wiki.filter',
    { target: 'commandCode', rarities: [5], effectQuery: '弱体无效' },
    ctx,
  );
  assert.deepEqual(
    (ccRes.data as { items: Array<{ id: number }> }).items.map((c) => c.id),
    [80001],
  );
});

test('compact trait expression round-trips cleanly and fgaa://page/chaldea/traits deep links validate safely', () => {
  const parsed = parseTraitExprCompact('(2002|2019)&!2007', (id) =>
    id === 2002 ? '龙' : id === 2019 ? '魔性' : undefined,
  );
  assert.ok(parsed);
  assert.equal(serializeTraitExprCompact(parsed), '(2002|2019)&!2007');

  const hydrated = hydrateTraitExprNames(parsed, (id) =>
    id === 2007 ? '阿尔托莉雅脸' : undefined,
  );
  assert.equal(serializeTraitExprCompact(hydrated), '(2002|2019)&!2007');

  // Deep link parses valid compact trait expression
  const deep = parseFgaaDeepLink(
    'fgaa://page/chaldea/traits?expr=(2002%262000)%26!1&title=%E9%BE%99%E4%B8%94%E7%A5%9E%E6%80%A7',
  );
  assert.deepEqual(deep, {
    type: 'page',
    page: 'chaldea',
    chaldeaRoute: 'servants',
    chaldeaTraitExpr: '(2002&2000)&!1',
    chaldeaTraitTitle: '龙且神性',
    routeKey: 'chaldea_traits',
  });

  // Malformed/unsafe expr is safely stripped while still opening empty trait filter
  const unsafeExpr = parseFgaaDeepLink('fgaa://page/chaldea/traits?expr=alert(1)');
  assert.deepEqual(unsafeExpr, {
    type: 'page',
    page: 'chaldea',
    chaldeaRoute: 'servants',
    routeKey: 'chaldea_traits',
  });

  // Shell navigation store propagates traitFilter target cleanly
  const store = useShellNavigationStore.getState();
  store.navigateToWikiTarget({
    route: 'servants',
    traitFilter: { exprCompact: '2002&2000', title: '龙且神性' },
  });
  const state = useShellNavigationStore.getState();
  assert.equal(state.page, 'chaldea');
  assert.equal(state.pendingWikiTarget?.traitFilter?.exprCompact, '2002&2000');
  state.clearPendingWikiTarget();
});
