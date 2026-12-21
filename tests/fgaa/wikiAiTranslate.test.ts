import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  WikiCeDetail,
  WikiCommandCodeDetail,
  WikiItemDetail,
  WikiMysticCodeDetail,
  WikiServantDetail,
  WikiServantLore,
  WikiSkillDetail,
} from '../../src/fgaa/chaldea/chaldeaDataStore.ts';
import {
  MAX_TRANSLATE_BATCH_ITEMS,
  MAX_TRANSLATE_FORMAT_ATTEMPTS,
  collectCeTranslationEntries,
  collectCommandCodeTranslationEntries,
  collectItemTranslationEntries,
  collectMysticCodeTranslationEntries,
  collectServantTranslationEntries,
  containsJapanese,
  containsJapaneseKana,
  containsJapaneseShinjitai,
  createAiFieldPicker,
  hasUntranslatedJapaneseInCe,
  hasUntranslatedJapaneseInCommandCode,
  hasUntranslatedJapaneseInItem,
  hasUntranslatedJapaneseInMysticCode,
  hasUntranslatedJapaneseInServant,
  isTextNeedingTranslation,
  parseAndValidateBatchReply,
  pickTranslatedOrOfficial,
  splitEntriesIntoBatches,
  translateBatchWithRetry,
} from '../../src/fgaa/chaldea/wikiAiTranslateCore.ts';

function makeSkill(overrides: Partial<WikiSkillDetail> = {}): WikiSkillDetail {
  return {
    id: 1001,
    slot: 1,
    strengthStatus: 0,
    priority: 1,
    name: '魔力放出',
    originalName: '魔力放出',
    icon: null,
    coolDown: [7, 6, 5],
    detail: '自身的Buster指令卡性能提升(1回合)',
    effects: [],
    ...overrides,
  };
}

function makeServant(overrides: Partial<WikiServantDetail> = {}): WikiServantDetail {
  return {
    id: 100100,
    collectionNo: 2,
    name: '阿尔托莉雅·潘德拉贡',
    nameJp: 'アルトリア・ペンドラゴン',
    nameEn: 'Altria Pendragon',
    aliases: [],
    classId: 1,
    className: 'Saber',
    classIcon: null,
    rarity: 5,
    cost: 16,
    lvMax: 90,
    gender: 'female',
    attribute: 'earth',
    policy: 'lawful',
    personality: 'good',
    cv: '川澄绫子',
    illustrator: '武内崇',
    obtain: 'gacha',
    icon: null,
    portraits: [],
    cards: [1, 2, 2, 3, 3],
    cardHits: { Buster: 1, Arts: 2, Quick: 2, Extra: 3 },
    atkBase: 1734,
    atkMax: 11221,
    hpBase: 2222,
    hpMax: 15150,
    starAbsorb: 102,
    starGen: 100,
    instantDeathChance: 210,
    npGainAtk: 0.86,
    npGainDef: 3.0,
    params: {},
    traits: ['骑乘', '阿尔托莉雅脸'],
    noblePhantasms: [],
    activeSkills: [],
    classPassives: [],
    appendSkills: [],
    ascensionMaterials: [],
    skillMaterials: [],
    appendMaterials: [],
    totalAscensionSkillMaterials: [],
    totalQp: 0,
    bondCeId: null,
    bondCeName: null,
    bondCeIcon: null,
    costumes: [],
    mcLink: null,
    ...overrides,
  };
}

test('parseAndValidateBatchReply validates keys, rejects invalid JSON/arrays/empty values, and ignores unexpected keys', () => {
  const expected = {
    'skill:1:name': 'スキルA',
    'skill:1:detail': '攻撃力をアップ',
    'voice:B01:subtitle': 'よろしくな',
  };

  // Valid fenced JSON
  const ok = parseAndValidateBatchReply(
    '```json\n{"skill:1:name":"技能A"," skill:1:detail ":"攻击力提升","voice:B01:subtitle":"请多关照"}\n```',
    expected,
  );
  assert.equal(ok.validJsonObject, true);
  assert.equal(ok.reason, null);
  assert.deepEqual(ok.missingKeys, []);
  assert.deepEqual(ok.invalidValueKeys, []);
  assert.deepEqual(ok.matched, {
    'skill:1:name': '技能A',
    'skill:1:detail': '攻击力提升',
    'voice:B01:subtitle': '请多关照',
  });

  // Malformed JSON
  const broken = parseAndValidateBatchReply('这不是JSON { broken', expected);
  assert.equal(broken.validJsonObject, false);
  assert.deepEqual(broken.matched, {});
  assert.deepEqual(broken.missingKeys, Object.keys(expected));

  // Array instead of object
  const arr = parseAndValidateBatchReply('["技能A", "攻击力提升", "请多关照"]', expected);
  assert.equal(arr.validJsonObject, false);
  assert.deepEqual(arr.missingKeys, Object.keys(expected));

  // Partial match with wrong key numbering & empty value
  const partial = parseAndValidateBatchReply(
    JSON.stringify({
      'skill:1:name': '技能A',
      'skill:1:detail': '   ',
      '1': '请多关照',
    }),
    expected,
  );
  assert.equal(partial.validJsonObject, true);
  assert.deepEqual(partial.matched, { 'skill:1:name': '技能A' });
  assert.deepEqual(partial.missingKeys, ['voice:B01:subtitle']);
  assert.deepEqual(partial.invalidValueKeys, ['skill:1:detail']);
  assert.deepEqual(partial.unexpectedKeys, ['1']);
  assert.ok(partial.reason);
});

test('translateBatchWithRetry retains valid entries and retries ONLY the errored subset', async () => {
  const batch = {
    'skill:1:name': 'スキル1',
    'skill:1:detail': '説明1',
    'lore:1:comment': 'プロフィール1',
    'voice:1:subtitle': 'ボイス1',
  };

  const requestedKeySets: string[][] = [];
  const retryEvents: Array<{ attempt: number; remainingCount: number }> = [];

  const result = await translateBatchWithRetry({
    batch,
    onRetry: (info) => {
      retryEvents.push({ attempt: info.attempt, remainingCount: info.remainingCount });
    },
    requestBatch: async (pending, ctx) => {
      requestedKeySets.push(Object.keys(pending));
      if (ctx.attempt === 1) {
        // 2 keys valid, 1 mangled key, 1 omitted
        return JSON.stringify({
          'skill:1:name': '技能1',
          'skill:1:detail': '说明1',
          lore_1_comment: '资料1',
        });
      }
      assert.ok(ctx.previousReason);
      // Attempt 2 must only receive the 2 failed keys
      return JSON.stringify({
        'lore:1:comment': '资料1',
        'voice:1:subtitle': '语音1',
      });
    },
  });

  assert.equal(result.attemptsUsed, 2);
  assert.deepEqual(result.failedKeys, []);
  assert.equal(result.lastError, null);
  assert.deepEqual(requestedKeySets, [
    ['skill:1:name', 'skill:1:detail', 'lore:1:comment', 'voice:1:subtitle'],
    ['lore:1:comment', 'voice:1:subtitle'],
  ]);
  assert.deepEqual(retryEvents, [{ attempt: 2, remainingCount: 2 }]);
  assert.deepEqual(result.translated, {
    'skill:1:name': '技能1',
    'skill:1:detail': '说明1',
    'lore:1:comment': '资料1',
    'voice:1:subtitle': '语音1',
  });
});

test('translateBatchWithRetry splits on invalid JSON format and caps batch size at 10 items', async () => {
  assert.equal(MAX_TRANSLATE_FORMAT_ATTEMPTS, 5);
  assert.equal(MAX_TRANSLATE_BATCH_ITEMS, 10);

  // Batch splitter caps every batch at <= 10 items even if caller passes a higher number
  const twentyFive: Array<[string, string]> = Array.from({ length: 25 }, (_, i) => [
    `k${i + 1}`,
    `テキスト${i + 1}`,
  ]);
  const batches = splitEntriesIntoBatches(twentyFive);
  assert.deepEqual(
    batches.map((b) => Object.keys(b).length),
    [10, 10, 5],
  );
  const clamped = splitEntriesIntoBatches(twentyFive, 50);
  assert.ok(clamped.every((b) => Object.keys(b).length <= 10));

  // Model chokes on >3 items at once, succeeds once split down to <=3 items
  const tenBatch: Record<string, string> = {};
  for (let i = 1; i <= 10; i += 1) {
    tenBatch[`k${i}`] = `テキスト${i}`;
  }
  const sizesSeen: number[] = [];
  const splitSizesReported: number[] = [];
  const splitRes = await translateBatchWithRetry({
    batch: tenBatch,
    onRetry: (info) => {
      if (info.splitBatchSize) splitSizesReported.push(info.splitBatchSize);
    },
    requestBatch: async (pending) => {
      const keys = Object.keys(pending);
      sizesSeen.push(keys.length);
      if (keys.length > 3) {
        return 'broken non-json output due to long batch';
      }
      const out: Record<string, string> = {};
      for (const k of keys) out[k] = `译文_${k}`;
      return JSON.stringify(out);
    },
  });
  assert.deepEqual(splitRes.failedKeys, []);
  assert.equal(Object.keys(splitRes.translated).length, 10);
  assert.equal(splitRes.translated.k1, '译文_k1');
  assert.equal(splitRes.translated.k10, '译文_k10');
  // Must have shrunk: 10 -> 5 -> 3 / 2 -> 5 -> 3 / 2
  assert.deepEqual(sizesSeen, [10, 5, 3, 2, 5, 3, 2]);
  assert.ok(splitSizesReported.includes(5) && splitSizesReported.includes(3));

  // Persistent failure on a single remaining key preserves partial successes and stops at maxAttempts
  const partialBatch = { k1: 'テキスト1', k2: 'テキスト2', k3: 'テキスト3' };
  let calls = 0;
  const result = await translateBatchWithRetry({
    batch: partialBatch,
    requestBatch: async (pending) => {
      calls += 1;
      const keys = Object.keys(pending);
      if (keys.length === 3) {
        // Resolves k1 only; k2 empty, k3 mangled
        return JSON.stringify({ k1: '文本1', k2: '', wrong_key_3: '文本3' });
      }
      if (keys.length === 2) {
        // Resolves k2 only; k3 still missing
        return JSON.stringify({ k2: '文本2' });
      }
      // Single remaining key k3 keeps returning bad format
      assert.deepEqual(keys, ['k3']);
      return '{"999": "错误的编号"}';
    },
  });

  assert.equal(calls, 5);
  assert.equal(result.attemptsUsed, 5);
  assert.deepEqual(result.translated, { k1: '文本1', k2: '文本2' });
  assert.deepEqual(result.failedKeys, ['k3']);
  assert.ok(result.lastError);
});

test('translateBatchWithRetry does not burn format retries on transport/auth errors', async () => {
  let calls = 0;
  await assert.rejects(
    translateBatchWithRetry({
      batch: { k1: 'テキスト1' },
      requestBatch: async () => {
        calls += 1;
        throw new Error('HTTP 401 Unauthorized');
      },
    }),
    /401 Unauthorized/,
  );
  assert.equal(calls, 1);
});

test('Item 4-3: Japanese detection & pickTranslatedOrOfficial handle pure-kanji JP with needsTranslation / untranslatedFields and official-CN fallback', () => {
  // Kana and strict JP shinjitai detection
  assert.equal(containsJapaneseKana('スキル'), true);
  assert.equal(containsJapaneseKana('戦闘続行'), false);
  assert.equal(containsJapaneseShinjitai('戦闘続行'), true);
  assert.equal(containsJapaneseShinjitai('対魔力'), true);
  assert.equal(containsJapaneseShinjitai('竜殺し'), true);
  assert.equal(containsJapaneseShinjitai('聖剣'), true);
  // Simplified & Traditional Chinese must NOT trigger JP shinjitai false positives
  assert.equal(containsJapanese('战斗续行'), false);
  assert.equal(containsJapanese('對魔力'), false);
  assert.equal(containsJapanese('圣剑'), false);
  assert.equal(containsJapanese('聖劍'), false);
  assert.equal(containsJapanese('龙杀'), false);
  assert.equal(containsJapanese('魔力放出'), false);
  assert.equal(containsJapanese('結界作成'), false);

  // Pure-kanji shared Hanzi (結界作成 / 魔力放出) with backend flag -> MUST use AI translation
  assert.equal(isTextNeedingTranslation('結界作成', true), true);
  assert.equal(
    pickTranslatedOrOfficial('結界作成', '结界作成', true),
    '结界作成',
  );
  assert.equal(
    pickTranslatedOrOfficial('魔力放出', '魔力放出（AI）', {
      fieldKey: 'skill:10:name',
      untranslatedFields: ['skill:10:name'],
    }),
    '魔力放出（AI）',
  );

  // Once official CN arrives (no longer in untranslatedFields and needsTranslation undefined/false),
  // pure-kanji official text MUST be preferred over stale AI translation
  assert.equal(
    pickTranslatedOrOfficial('结界作成', '旧AI译文', {
      fieldKey: 'skill:10:name',
      untranslatedFields: [],
    }),
    '结界作成',
  );
  assert.equal(
    pickTranslatedOrOfficial('魔力放出', '旧AI译文', false),
    '魔力放出',
  );

  // Legacy payload without Rust flags still falls back cleanly for kana and JP-only shinjitai
  assert.equal(pickTranslatedOrOfficial('対魔力', '对魔力'), '对魔力');
  assert.equal(pickTranslatedOrOfficial('聖剣', '圣剑'), '圣剑');
  assert.equal(pickTranslatedOrOfficial('スキルA', '技能A'), '技能A');
  assert.equal(pickTranslatedOrOfficial('对魔力', 'AI对魔力'), '对魔力');

  // createAiFieldPicker integrates trFields + untranslatedFields + explicit flags + CE alias
  const pick = createAiFieldPicker(
    {
      'skill:10:name': '结界作成',
      'skill:11:name': '不应使用的旧AI译文',
      'ce:skill:99:detail': '礼装技能AI译文',
    },
    ['skill:10:name', 'skill:99:detail'],
  );
  assert.equal(pick('skill:10:name', '結界作成'), '结界作成');
  assert.equal(pick('skill:11:name', '魔力放出'), '魔力放出');
  assert.equal(pick('ce:skill:99:detail', '効果説明'), '礼装技能AI译文');
  assert.equal(pick('skill:11:name', '魔力放出', true), '不应使用的旧AI译文');
});

test('Item 4-1: collectServantTranslationEntries covers all newly added servant detail fields and deduplicates shared passive IDs', () => {
  const sharedPassive = makeSkill({
    id: 501,
    name: '陣地作成',
    detail: '自身のArtsカード性能をアップ',
    nameUntranslated: true,
    detailUntranslated: true,
    unlockCondition: { summary: '霊基再臨第3段階', summaryUntranslated: true },
    castConditions: ['場が〔海辺〕特性の時'],
  });
  const overwriteOnlyPassive = makeSkill({
    id: 502,
    name: '単独顕現',
    detail: '自身のクリティカル威力をアップ',
    nameUntranslated: true,
    detailUntranslated: true,
  });
  const extraFixed = makeSkill({
    id: 601,
    name: '常駐特殊パッシブ',
    detail: '常駐の特殊効果',
    unlockCondition: { summary: '特定のクエストクリアで開放' },
  });
  const extraMain = makeSkill({
    id: 602,
    name: '結界作成',
    detail: '主线特殊被动说明',
    nameUntranslated: true,
  });
  const extraEvent = makeSkill({
    id: 603,
    name: 'イベント特攻',
    detail: 'イベントクエストで攻撃威力アップ',
  });

  const servant = makeServant({
    bondCeName: '絆礼装名',
    combatForms: [
      {
        id: 'form_1',
        label: '第一再臨',
        displayName: '謎のヒロインX',
        npIds: [2001],
        skillIds: [3001],
        defaultSelected: true,
      },
    ],
    noblePhantasms: [
      {
        id: 2001,
        slot: 1,
        strengthStatus: 0,
        priority: 1,
        card: 2,
        rank: 'EX',
        npTypeLabel: '对军宝具',
        npCategory: 'aoe',
        name: '約束された勝利の剣',
        originalName: '約束された勝利の剣',
        nameUntranslated: true,
        ruby: 'エクスカリバー',
        rubyUntranslated: true,
        detail: '敵全体に強力な攻撃',
        detailUntranslated: true,
        npHits: 1,
        unlockCondition: {
          summary: '幕間の物語「聖剣の目覚め」クリア',
          summaryUntranslated: true,
        },
        overwriteVariants: [
          {
            label: '霊衣開放時',
            name: '真名解放',
            nameUntranslated: true,
            ruby: 'トゥルーネーム',
            rubyUntranslated: true,
          },
        ],
        effects: [],
      },
    ],
    activeSkills: [
      makeSkill({
        id: 3001,
        name: '魔力放出',
        nameUntranslated: true,
        detail: '自身のBusterカード性能をアップ',
        unlockCondition: { summary: '強化クエスト1クリア', summaryUntranslated: true },
        nameVariants: [
          {
            name: '真名スキル',
            originalName: '真名スキル',
            nameUntranslated: true,
            condQuestName: '第2部第7章クリア',
            condQuestNameUntranslated: true,
            condSummary: '特定クエストクリア後',
          },
        ],
        castConditions: ['HP50%以上の時のみ使用可能'],
        selectOptions: {
          title: '宝具カード選択',
          titleUntranslated: true,
          buttons: [
            { index: 1, name: '紅蓮', originalName: '紅蓮', nameUntranslated: true },
            { index: 2, name: '蒼氷', originalName: '蒼氷', nameUntranslated: true },
          ],
        },
      }),
    ],
    classPassives: [sharedPassive],
    overwriteClassPassives: [
      {
        key: 'costume_11',
        label: '霊衣「夏服」',
        labelUntranslated: true,
        costumeIds: [11],
        passiveIds: [501, 502],
        skills: [sharedPassive, overwriteOnlyPassive],
      },
    ],
    extraPassivesFixed: [{ category: 'fixed', isExpired: false, skill: extraFixed }],
    extraPassivesMain: [{ category: 'main', isExpired: false, skill: extraMain }],
    extraPassivesEvent: [
      {
        category: 'event',
        eventId: 80123,
        eventName: 'サマーキャンプ',
        isExpired: true,
        skill: extraEvent,
      },
    ],
    appendSkills: [
      makeSkill({
        id: 701,
        name: '追撃技巧向上',
        detail: '自身のExtra Attackカードの性能をアップ',
        unlockCondition: { summary: 'サーヴァントコイン120枚で開放' },
      }),
    ],
    untranslatedFields: [
      'svt:bondCeName',
      'form:form_1:label',
      'form:form_1:displayName',
      'skill:3001:cast:0',
      'extraEvent:80123:name',
    ],
  });

  const lore: WikiServantLore = {
    id: servant.id,
    sourceRegion: 'jp',
    comments: [{ id: 1, title: '羁绊1', condMessage: '絆Lv.1で開放', comment: 'プロフィール本文' }],
    voiceGroups: [
      {
        groupType: 'battle',
        label: '战斗',
        lines: [{ key: 'B01', name: '開始1', subtitle: 'いくぞ！', audioUrl: null }],
      },
    ],
  };

  assert.equal(hasUntranslatedJapaneseInServant(servant, lore), true);
  const entries = collectServantTranslationEntries(servant, lore);
  const map = new Map(entries);

  // No duplicate keys even though passive 501 is in both classPassives and overwriteClassPassives
  assert.equal(entries.length, map.size);

  // Verify every newly added Section 4-1 field is collected
  assert.equal(map.get('svt:bondCeName'), '絆礼装名');
  assert.equal(map.get('form:form_1:label'), '第一再臨');
  assert.equal(map.get('form:form_1:displayName'), '謎のヒロインX');
  assert.equal(map.get('np:2001:name'), '約束された勝利の剣');
  assert.equal(map.get('np:2001:ruby'), 'エクスカリバー');
  assert.equal(map.get('np:2001:detail'), '敵全体に強力な攻撃');
  assert.equal(map.get('np:2001:unlock'), '幕間の物語「聖剣の目覚め」クリア');
  assert.equal(map.get('np:2001:overwrite:0:label'), '霊衣開放時');
  assert.equal(map.get('np:2001:overwrite:0:name'), '真名解放');
  assert.equal(map.get('np:2001:overwrite:0:ruby'), 'トゥルーネーム');
  assert.equal(map.get('skill:3001:name'), '魔力放出');
  assert.equal(map.get('skill:3001:unlock'), '強化クエスト1クリア');
  assert.equal(map.get('skill:3001:variant:0'), '真名スキル');
  assert.equal(map.get('skill:3001:variant:0:quest'), '第2部第7章クリア');
  assert.equal(map.get('skill:3001:variant:0:cond'), '特定クエストクリア後');
  assert.equal(map.get('skill:3001:cast:0'), 'HP50%以上の時のみ使用可能');
  assert.equal(map.get('skill:3001:select:title'), '宝具カード選択');
  assert.equal(map.get('skill:3001:select:btn:1'), '紅蓮');
  assert.equal(map.get('skill:3001:select:btn:2'), '蒼氷');
  assert.equal(map.get('overwriteGroup:costume_11:label'), '霊衣「夏服」');
  assert.equal(map.get('passive:501:name'), '陣地作成');
  assert.equal(map.get('passive:501:unlock'), '霊基再臨第3段階');
  assert.equal(map.get('passive:501:cast:0'), '場が〔海辺〕特性の時');
  assert.equal(map.get('passive:502:name'), '単独顕現');
  assert.equal(map.get('extra:601:name'), '常駐特殊パッシブ');
  assert.equal(map.get('extra:601:unlock'), '特定のクエストクリアで開放');
  assert.equal(map.get('extra:602:name'), '結界作成');
  assert.equal(map.get('extra:603:name'), 'イベント特攻');
  assert.equal(map.get('extraEvent:80123:name'), 'サマーキャンプ');
  assert.equal(map.get('append:701:unlock'), 'サーヴァントコイン120枚で開放');
  assert.equal(map.get('lore:1:comment'), 'プロフィール本文');
  assert.equal(map.get('voice:B01:subtitle'), 'いくぞ！');

  // Fully localized CN servant returns false
  const cnServant = makeServant({
    bondCeName: '圣剑的羁绊',
    activeSkills: [makeSkill({ name: '魔力放出', detail: '自身红卡性能提升(1回合)' })],
  });
  assert.equal(hasUntranslatedJapaneseInServant(cnServant), false);
});

test('Item 4-2 & 4-3: CE, Mystic Code, Command Code, and Item collectors cover all fields including pure-kanji untranslatedFields', () => {
  // Craft Essence
  const ce: WikiCeDetail = {
    id: 940001,
    collectionNo: 1,
    name: '黒の聖杯',
    nameJp: '黒の聖杯',
    nameEn: 'The Black Grail',
    rarity: 5,
    cost: 12,
    lvMax: 100,
    atkBase: 600,
    atkMax: 2400,
    hpBase: 0,
    hpMax: 0,
    illustrator: '武内崇',
    obtain: 'gacha',
    category: 'normal',
    icon: null,
    portrait: null,
    profile: '純漢字の解説文',
    skills: [
      makeSkill({
        id: 9901,
        name: '結界作成',
        detail: '自身の宝具威力を60%アップ',
        nameUntranslated: true,
        detailUntranslated: true,
        unlockCondition: { condLimitCount: 4, summary: '最大解放時', summaryUntranslated: true },
        isMlb: true,
      }),
    ],
    bondSvtId: 100100,
    bondSvtName: 'アルトリア',
    bondSvtIcon: null,
    untranslatedFields: ['ce:name', 'ce:profile', 'ce:bondSvtName', 'ce:skill:9901:name'],
  };
  assert.equal(hasUntranslatedJapaneseInCe(ce), true);
  const ceMap = new Map(collectCeTranslationEntries(ce));
  assert.equal(ceMap.get('ce:name'), '黒の聖杯');
  assert.equal(ceMap.get('ce:profile'), '純漢字の解説文');
  assert.equal(ceMap.get('ce:bondSvtName'), 'アルトリア');
  assert.equal(ceMap.get('ce:skill:9901:name'), '結界作成');
  assert.equal(ceMap.get('ce:skill:9901:detail'), '自身の宝具威力を60%アップ');
  assert.equal(ceMap.get('ce:skill:9901:unlock'), '最大解放時');

  // Mystic Code
  const mc: WikiMysticCodeDetail = {
    id: 20,
    name: '決戦用カルデア制服',
    nameJp: '決戦用カルデア制服',
    nameEn: 'Decisive Battle Chaldea Uniform',
    detail: '最終決戦に向けて調整された魔術礼装。',
    maxLv: 10,
    totalExp: 1000000,
    icon: null,
    figureMale: null,
    figureFemale: null,
    faceMale: null,
    faceFemale: null,
    skills: [
      makeSkill({
        id: 8001,
        name: '全体強化',
        detail: '味方全体の攻撃力＆宝具威力をアップ(1回合)',
        nameUntranslated: true,
        detailUntranslated: true,
      }),
    ],
    untranslatedFields: ['mc:name', 'mc:detail', 'skill:8001:name', 'skill:8001:detail'],
  };
  assert.equal(hasUntranslatedJapaneseInMysticCode(mc), true);
  const mcMap = new Map(collectMysticCodeTranslationEntries(mc));
  assert.equal(mcMap.get('mc:name'), '決戦用カルデア制服');
  assert.equal(mcMap.get('mc:detail'), '最終決戦に向けて調整された魔術礼装。');
  assert.equal(mcMap.get('skill:8001:name'), '全体強化');
  assert.equal(mcMap.get('skill:8001:detail'), '味方全体の攻撃力＆宝具威力をアップ(1回合)');

  const cnMc: WikiMysticCodeDetail = {
    ...mc,
    name: '决战用迦勒底制服',
    detail: '为最终决战调整的魔术礼装。',
    skills: [makeSkill({ id: 8001, name: '全体强化', detail: '己方全体攻击力与宝具威力提升(1回合)' })],
    untranslatedFields: [],
  };
  assert.equal(hasUntranslatedJapaneseInMysticCode(cnMc), false);

  // Command Code
  const cc: WikiCommandCodeDetail = {
    id: 5001,
    collectionNo: 100,
    name: '八葉の鏡',
    nameJp: '八葉の鏡',
    nameEn: 'Mirror of Eight Leaves',
    rarity: 5,
    illustrator: '画师A',
    comment: '神代の秘宝。',
    icon: null,
    portrait: null,
    skills: [
      makeSkill({
        id: 7001,
        name: '鏡面守護',
        detail: '刻印されたカードによる攻撃時に弱体解除',
        nameUntranslated: true,
        detailUntranslated: true,
      }),
    ],
    untranslatedFields: ['cc:name', 'cc:comment', 'skill:7001:name', 'skill:7001:detail'],
  };
  assert.equal(hasUntranslatedJapaneseInCommandCode(cc), true);
  const ccMap = new Map(collectCommandCodeTranslationEntries(cc));
  assert.equal(ccMap.get('cc:name'), '八葉の鏡');
  assert.equal(ccMap.get('cc:comment'), '神代の秘宝。');
  assert.equal(ccMap.get('skill:7001:name'), '鏡面守護');
  assert.equal(ccMap.get('skill:7001:detail'), '刻印されたカードによる攻撃時に弱体解除');

  const cnCc: WikiCommandCodeDetail = {
    ...cc,
    name: '八叶之镜',
    comment: '神代的秘宝。',
    skills: [makeSkill({ id: 7001, name: '镜面守护', detail: '使用被刻印的指令卡攻击时弱化解除' })],
    untranslatedFields: [],
  };
  assert.equal(hasUntranslatedJapaneseInCommandCode(cnCc), false);

  // Item
  const item: WikiItemDetail = {
    id: 6501,
    name: '虚影の塵',
    nameJp: '虚影の塵',
    nameEn: 'Void Dust',
    rarity: 2,
    itemType: 'skillLvUp',
    category: 'bronze',
    icon: null,
    detail: '影の残滓。',
    usedBy: [],
    untranslatedFields: ['item:name', 'item:detail'],
  };
  assert.equal(hasUntranslatedJapaneseInItem(item), true);
  const itemMap = new Map(collectItemTranslationEntries(item));
  assert.equal(itemMap.get('item:name'), '虚影の塵');
  assert.equal(itemMap.get('item:detail'), '影の残滓。');

  // Pure-kanji item name with untranslatedFields (no kana at all!)
  const pureKanjiItem: WikiItemDetail = {
    ...item,
    name: '凶骨',
    detail: '太古遺骨',
    untranslatedFields: ['item:name', 'item:detail'],
  };
  assert.equal(hasUntranslatedJapaneseInItem(pureKanjiItem), true);
  assert.deepEqual(collectItemTranslationEntries(pureKanjiItem), [
    ['item:name', '凶骨'],
    ['item:detail', '太古遺骨'],
  ]);

  const cnItem: WikiItemDetail = {
    ...item,
    name: '凶骨',
    detail: '散落在地上的白骨。',
    untranslatedFields: [],
  };
  assert.equal(hasUntranslatedJapaneseInItem(cnItem), false);
});

test('P2.2: AI collectors include CE/CC castConditions and passive/overwrite/extra/append nameVariants and selectOptions', () => {
  const ceWithCast: WikiCeDetail = {
    id: 940099,
    collectionNo: 99,
    name: '中文礼装名',
    nameJp: '礼装名',
    nameEn: 'CE',
    rarity: 5,
    cost: 12,
    lvMax: 100,
    atkBase: 500,
    atkMax: 2000,
    hpBase: 0,
    hpMax: 0,
    illustrator: '画师',
    obtain: 'gacha',
    category: 'bond',
    icon: null,
    portrait: null,
    profile: '中文介绍',
    skills: [
      makeSkill({
        id: 9910,
        name: '中文技能名',
        detail: '中文效果说明',
        castConditions: ['アルトリア装備時のみ発動'],
        nameVariants: [{ name: '変身礼装名', originalName: '変身礼装名', nameUntranslated: true }],
        selectOptions: {
          title: '礼装選択',
          titleUntranslated: true,
          buttons: [{ index: 1, name: 'ボタン1', originalName: 'ボタン1', nameUntranslated: true }],
        },
      }),
    ],
    bondSvtId: null,
    bondSvtName: null,
    bondSvtIcon: null,
    untranslatedFields: [],
  };
  const ceMap = new Map(collectCeTranslationEntries(ceWithCast));
  assert.equal(ceMap.get('ce:skill:9910:cast:0'), 'アルトリア装備時のみ発動');
  assert.equal(ceMap.get('ce:skill:9910:variant:0'), '変身礼装名');
  assert.equal(ceMap.get('ce:skill:9910:select:title'), '礼装選択');
  assert.equal(ceMap.get('ce:skill:9910:select:btn:1'), 'ボタン1');

  const ccWithCast: WikiCommandCodeDetail = {
    id: 5099,
    collectionNo: 99,
    name: '中文纹章名',
    nameJp: '紋章名',
    nameEn: 'CC',
    rarity: 5,
    illustrator: '画师',
    comment: '中文说明',
    icon: null,
    portrait: null,
    skills: [
      makeSkill({
        id: 7099,
        name: '中文刻印',
        detail: '中文效果',
        castConditions: ['特定サーヴァント刻印時のみ'],
        nameVariants: [{ name: '紋章別名', originalName: '紋章別名', nameUntranslated: true }],
      }),
    ],
    untranslatedFields: [],
  };
  const ccMap = new Map(collectCommandCodeTranslationEntries(ccWithCast));
  assert.equal(ccMap.get('skill:7099:cast:0'), '特定サーヴァント刻印時のみ');
  assert.equal(ccMap.get('skill:7099:variant:0'), '紋章別名');

  const servantWithPassiveVariants = makeServant({
    classPassives: [
      makeSkill({
        id: 511,
        name: '对魔力',
        detail: '中文被动说明',
        nameVariants: [
          {
            name: '対魔力（別名）',
            originalName: '対魔力（別名）',
            nameUntranslated: true,
            condQuestName: '特定クエスト',
            condQuestNameUntranslated: true,
            condSummary: 'クエストクリア後',
          },
        ],
      }),
    ],
    overwriteClassPassives: [
      {
        key: 'ov_1',
        label: '灵衣覆盖',
        passiveIds: [512],
        skills: [
          makeSkill({
            id: 512,
            name: '单独行动',
            detail: '中文说明',
            nameVariants: [{ name: '単独行動EX', originalName: '単独行動EX', nameUntranslated: true }],
          }),
        ],
      },
    ],
    extraPassivesFixed: [
      {
        category: 'fixed',
        isExpired: false,
        skill: makeSkill({
          id: 611,
          name: '常驻被动',
          detail: '中文说明',
          nameVariants: [{ name: '常駐別名', originalName: '常駐別名', nameUntranslated: true }],
        }),
      },
    ],
    appendSkills: [
      makeSkill({
        id: 711,
        name: '追击技巧向上',
        detail: '中文说明',
        nameVariants: [{ name: 'アペンド別名', originalName: 'アペンド別名', nameUntranslated: true }],
      }),
    ],
  });
  const svtMap = new Map(collectServantTranslationEntries(servantWithPassiveVariants));
  assert.equal(svtMap.get('passive:511:variant:0'), '対魔力（別名）');
  assert.equal(svtMap.get('passive:511:variant:0:quest'), '特定クエスト');
  assert.equal(svtMap.get('passive:511:variant:0:cond'), 'クエストクリア後');
  assert.equal(svtMap.get('passive:512:variant:0'), '単独行動EX');
  assert.equal(svtMap.get('extra:611:variant:0'), '常駐別名');
  assert.equal(svtMap.get('append:711:variant:0'), 'アペンド別名');
});
