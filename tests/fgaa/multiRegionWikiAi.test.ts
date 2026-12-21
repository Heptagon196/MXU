import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import type {
  WikiDetailFetchOptions,
  WikiServantDetail,
  WikiServantLore,
} from '../../src/fgaa/chaldea/chaldeaDataStore';

function installMemoryLocalStorage(): Map<string, string> {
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
  return store;
}

installMemoryLocalStorage();

let wikiHelpers: typeof import('../../src/fgaa/chaldea/wikiHelpers');
let agentOrchestrator: typeof import('../../src/fgaa/ai/agentOrchestrator');
let voiceBridge: typeof import('../../src/fgaa/chaldea/voice/voiceBridge');
let wikiAiTranslate: typeof import('../../src/fgaa/chaldea/wikiAiTranslate');
let chaldeaDataStore: typeof import('../../src/fgaa/chaldea/chaldeaDataStore');

before(async () => {
  [wikiHelpers, agentOrchestrator, voiceBridge, wikiAiTranslate, chaldeaDataStore] =
    await Promise.all([
      import('../../src/fgaa/chaldea/wikiHelpers'),
      import('../../src/fgaa/ai/agentOrchestrator'),
      import('../../src/fgaa/chaldea/voice/voiceBridge'),
      import('../../src/fgaa/chaldea/wikiAiTranslate'),
      import('../../src/fgaa/chaldea/chaldeaDataStore'),
    ]);
});

function makeMinimalServantDetail(id = 100100): WikiServantDetail {
  return {
    id,
    collectionNo: 2,
    name: '阿尔托莉雅·潘德拉贡',
    nameJp: 'アルトリア・ペンドラゴン',
    nameEn: 'Altria Pendragon',
    classId: 1,
    className: 'Saber',
    rarity: 5,
    cost: 16,
    attribute: '地',
    gender: '女性',
    alignments: ['秩序', '善'],
    obtain: '常驻',
    atkBase: 1734,
    atkMax: 11221,
    atkLv100: 12283,
    atkLv120: 14416,
    hpBase: 2222,
    hpMax: 15150,
    hpLv100: 16597,
    hpLv120: 19492,
    cards: [1, 1, 2, 2, 3],
    starAbsorb: 102,
    starGen: 10,
    deathRate: 21,
    npGainAtk: 0.86,
    npGainDef: 3,
    hits: { quick: 2, arts: 2, buster: 1, extra: 3, np: 1 },
    traits: [],
    noblePhantasms: [],
    activeSkills: [],
    classPassives: [],
    appendSkills: [],
    ascensionMaterials: [],
    skillMaterials: [],
    appendMaterials: [],
    portraits: [],
    illustrator: '',
    cv: '',
    untranslatedFields: [],
  } as unknown as WikiServantDetail;
}

test('pickLocalizedEntityName respects global UI language across all 5 locales with clean fallback', () => {
  const { pickLocalizedEntityName, pickSecondaryEntityName } = wikiHelpers;
  const artoria = {
    nameCn: '阿尔托莉雅·潘德拉贡',
    nameTw: '阿爾托莉亞・潘德拉剛',
    nameJp: 'アルトリア・ペンドラゴン',
    nameEn: 'Altria Pendragon',
    nameKr: '아르토리아 펜드래건',
  };

  assert.equal(pickLocalizedEntityName(artoria, 'zh-CN'), '阿尔托莉雅·潘德拉贡');
  assert.equal(pickLocalizedEntityName(artoria, 'zh-TW'), '阿爾托莉亞・潘德拉剛');
  assert.equal(pickLocalizedEntityName(artoria, 'ja-JP'), 'アルトリア・ペンドラゴン');
  assert.equal(pickLocalizedEntityName(artoria, 'en-US'), 'Altria Pendragon');
  assert.equal(pickLocalizedEntityName(artoria, 'ko-KR'), '아르토리아 펜드래건');

  // Fallback when optional regional names are missing
  const jpOnly = { nameJp: '謎の新サーヴァント' };
  assert.equal(pickLocalizedEntityName(jpOnly, 'zh-CN'), '謎の新サーヴァント');
  assert.equal(pickLocalizedEntityName(jpOnly, 'en-US'), '謎の新サーヴァント');
  assert.equal(pickLocalizedEntityName(jpOnly, 'ko-KR'), '謎の新サーヴァント');

  // Secondary subtitle never duplicates primary name
  assert.equal(
    pickSecondaryEntityName(artoria, pickLocalizedEntityName(artoria, 'zh-CN'), 'zh-CN'),
    'アルトリア・ペンドラゴン',
  );
  assert.equal(
    pickSecondaryEntityName(artoria, pickLocalizedEntityName(artoria, 'ja-JP'), 'ja-JP'),
    'Altria Pendragon',
  );
  assert.equal(
    pickSecondaryEntityName(artoria, pickLocalizedEntityName(artoria, 'en-US'), 'en-US'),
    'アルトリア・ペンドラゴン',
  );
  assert.equal(
    pickSecondaryEntityName(jpOnly, pickLocalizedEntityName(jpOnly, 'ja-JP'), 'ja-JP'),
    null,
  );
});

test('matchesLocalizedEntityQuery matches queries across CN, TW, JP, EN, KR, and aliases', () => {
  const { matchesLocalizedEntityQuery } = wikiHelpers;
  const entity = {
    nameCn: '阿尔托莉雅·潘德拉贡',
    nameTw: '阿爾托莉亞・潘德拉剛',
    nameJp: 'アルトリア・ペンドラゴン',
    nameEn: 'Altria Pendragon',
    nameKr: '아르토리아 펜드래건',
    aliases: ['呆毛王', 'Saber'],
  };

  assert.equal(matchesLocalizedEntityQuery(entity, 'altria'), true);
  assert.equal(matchesLocalizedEntityQuery(entity, 'アルトリア'), true);
  assert.equal(matchesLocalizedEntityQuery(entity, '阿尔托莉雅'), true);
  assert.equal(matchesLocalizedEntityQuery(entity, '아르토리아'), true);
  assert.equal(matchesLocalizedEntityQuery(entity, '呆毛王'), true);
  assert.equal(matchesLocalizedEntityQuery(entity, 'gilgamesh'), false);
});

test('buildResponseLanguageInstruction adapts to all 5 locales while preserving dual-region Chaldea cross-check', () => {
  const { buildResponseLanguageInstruction } = agentOrchestrator;
  const en = buildResponseLanguageInstruction('en-US');
  assert.match(en, /English/i);
  assert.match(en, /Chaldea/i);
  assert.match(en, /JP/);

  const ja = buildResponseLanguageInstruction('ja-JP');
  assert.match(ja, /日本語/);
  assert.match(ja, /Chaldea/);
  assert.match(ja, /JP/);

  const ko = buildResponseLanguageInstruction('ko-KR');
  assert.match(ko, /한국어/);
  assert.match(ko, /Chaldea/);

  const tw = buildResponseLanguageInstruction('zh-TW');
  assert.match(tw, /繁體中文/);
  assert.match(tw, /Chaldea/);

  const cn = buildResponseLanguageInstruction('zh-CN');
  assert.match(cn, /简体中文/);

  // Compact mode keeps zh-CN empty for tight small-window executor budgets
  assert.equal(buildResponseLanguageInstruction('zh-CN', true), '');
  assert.match(buildResponseLanguageInstruction('en-US', true), /English/i);
});

test('resolveWikiAiTargetLanguage enforces official-first terminology parity & explicit closing output language for all 4 translation targets', () => {
  const { resolveWikiAiTargetLanguage } = wikiAiTranslate;
  const { isWikiAiTranslationSkippedForLang } = chaldeaDataStore;

  const zhCn = resolveWikiAiTargetLanguage('zh-CN');
  assert.equal(zhCn.code, 'zh-CN');
  assert.equal(zhCn.skipAiTranslation, false);
  assert.match(zhCn.systemPrompt, /官方术语为第一优先.*Mooncell/);
  assert.match(zhCn.systemPrompt, /对肃正防御/);
  assert.match(zhCn.systemPrompt, /魔术礼装/);
  assert.match(zhCn.systemPrompt, /概念礼装/);
  assert.match(zhCn.systemPrompt, /最终输出语言要求.*简体中文 \(zh-CN\)/);

  const zhTw = resolveWikiAiTargetLanguage('zh-TW');
  assert.equal(zhTw.code, 'zh-TW');
  assert.equal(zhTw.skipAiTranslation, false);
  assert.match(zhTw.systemPrompt, /台服.*官方术语为第一优先.*Mooncell/);
  assert.match(zhTw.systemPrompt, /Buster指令卡性能提升/);
  assert.match(zhTw.systemPrompt, /技能冷卻時間減少/);
  assert.match(zhTw.systemPrompt, /對肅正防禦/);
  assert.match(zhTw.systemPrompt, /魔術禮裝/);
  assert.match(zhTw.systemPrompt, /最终输出语言要求.*繁體中文 \(zh-TW\)/);

  const enUs = resolveWikiAiTargetLanguage('en-US');
  assert.equal(enUs.code, 'en-US');
  assert.equal(enUs.skipAiTranslation, false);
  assert.match(enUs.systemPrompt, /NA.*官方术语为第一优先.*Mooncell/);
  assert.match(enUs.systemPrompt, /Buster Card Effectiveness Up/);
  assert.match(enUs.systemPrompt, /Gain C\. Stars Each Turn/);
  assert.match(enUs.systemPrompt, /Skill Cooldown Reduction/);
  assert.match(enUs.systemPrompt, /Special Attack/);
  assert.match(enUs.systemPrompt, /Final output language MUST be strictly English \(en-US\)/);

  const koKr = resolveWikiAiTargetLanguage('ko-KR');
  assert.equal(koKr.code, 'ko-KR');
  assert.equal(koKr.skipAiTranslation, false);
  assert.match(koKr.systemPrompt, /韩服.*官方术语为第一优先.*Mooncell/);
  assert.match(koKr.systemPrompt, /버스터 카드 성능 업/);
  assert.match(koKr.systemPrompt, /매 턴 스타 획득/);
  assert.match(koKr.systemPrompt, /스킬 쿨타임 감소/);
  assert.match(koKr.systemPrompt, /강화 해제 내성/);
  assert.match(koKr.systemPrompt, /최종 출력 언어는 반드시 한국어\(ko-KR\)/);

  const jaJp = resolveWikiAiTargetLanguage('ja-JP');
  assert.equal(jaJp.code, 'ja-JP');
  assert.equal(jaJp.skipAiTranslation, true);
  assert.equal(isWikiAiTranslationSkippedForLang('ja-JP'), true);
  assert.equal(isWikiAiTranslationSkippedForLang('en-US'), false);
});

test('buildVoiceAiTranslationSystemPrompt enforces official-first terminology & explicit final output language across all 4 targets, empty for ja-JP', () => {
  const { buildVoiceAiTranslationSystemPrompt } = voiceBridge;
  for (const [lang, expectedClosing] of [
    ['zh-CN', /简体中文 \(zh-CN\)/],
    ['zh-TW', /繁體中文 \(zh-TW\)/],
    ['en-US', /strictly English \(en-US\)/],
    ['ko-KR', /한국어\(ko-KR\)/],
  ] as const) {
    const prompt = buildVoiceAiTranslationSystemPrompt(lang);
    assert.match(prompt, /官方术语.*Mooncell/);
    assert.match(prompt, /从者名称与宝具专有名词/);
    assert.match(prompt, /保留原有换行格式/);
    assert.match(prompt, expectedClosing);
  }
  assert.equal(buildVoiceAiTranslationSystemPrompt('ja-JP'), '');
});

test('ja-JP skip guard: wiki & voice AI translation both no-op without calling AI or mutating cache', async () => {
  installMemoryLocalStorage();
  const { translateServantAllWithAi } = wikiAiTranslate;
  const { translateSingleVoiceLineWithAi } = voiceBridge;

  let loreCalled = false;
  const wikiRes = await translateServantAllWithAi({
    detail: makeMinimalServantDetail(100100),
    lang: 'ja-JP',
    fetchLoreFn: async () => {
      loreCalled = true;
      throw new Error('should not be called in ja-JP mode');
    },
  });
  assert.equal(loreCalled, false);
  assert.equal(wikiRes.record, null);
  assert.equal(wikiRes.translatedCount, 0);
  assert.equal(wikiRes.failedCount, 0);

  let chatCalled = false;
  let saveCalled = false;
  const voiceRes = await translateSingleVoiceLineWithAi({
    servant: { id: 100100, name: 'アルトリア', nameJp: 'アルトリア', noblePhantasms: [] },
    voiceKey: 'summon_1',
    japaneseText: '問おう、あなたが私のマスターか。',
    targetLanguage: 'ja-JP',
    deps: {
      loadConfig: async () => {
        throw new Error('should not load AI config in ja-JP mode');
      },
      callChat: async () => {
        chatCalled = true;
        return 'should not run';
      },
      saveRecord: async (rec) => {
        saveCalled = true;
        return rec;
      },
    },
  });
  assert.equal(chatCalled, false);
  assert.equal(saveCalled, false);
  assert.equal(voiceRes.skipped, true);
  assert.equal(voiceRes.record, null);
  assert.equal(voiceRes.translatedText, '問おう、あなたが私のマスターか。');
});

test('Per-language AI translation cache isolates zh-CN, en-US, zh-TW, ko-KR and never leaks zh-CN into other languages', async () => {
  const store = installMemoryLocalStorage();
  const {
    deleteAiTranslation,
    fetchAiTranslation,
    normalizeWikiAiTargetLang,
    saveAiTranslation,
    setAiTranslationEnabled,
  } = chaldeaDataStore;

  // Save zh-CN record -> stored at legacy key for backward compatibility
  await saveAiTranslation(
    {
      kind: 'servant',
      id: 100100,
      enabled: true,
      model: 'gpt-4o',
      updatedAt: '2026-12-21T00:00:00Z',
      fields: { 'svt:name': '阿尔托莉雅' },
    },
    'zh-CN',
  );
  assert.ok(store.has('fgaa_wiki_tr_servant_100100'));
  assert.equal(normalizeWikiAiTargetLang('zh-CN'), 'zh-CN');

  // Switching to en-US / zh-TW / ko-KR / ja-JP MUST NOT return the zh-CN cached record!
  assert.equal(await fetchAiTranslation('servant', 100100, 'en-US'), null);
  assert.equal(await fetchAiTranslation('servant', 100100, 'zh-TW'), null);
  assert.equal(await fetchAiTranslation('servant', 100100, 'ko-KR'), null);
  assert.equal(await fetchAiTranslation('servant', 100100, 'ja-JP'), null);

  // Save en-US record -> isolated key, both zh-CN and en-US coexist cleanly
  await saveAiTranslation(
    {
      kind: 'servant',
      id: 100100,
      enabled: true,
      model: 'gpt-4o',
      updatedAt: '2026-12-21T00:01:00Z',
      fields: { 'svt:name': 'Altria Pendragon' },
    },
    'en-US',
  );
  assert.ok(store.has('fgaa_wiki_tr_servant_100100_en-US'));

  const cnRec = await fetchAiTranslation('servant', 100100, 'zh-CN');
  const enRec = await fetchAiTranslation('servant', 100100, 'en-US');
  assert.equal(cnRec?.targetLang, 'zh-CN');
  assert.equal(cnRec?.fields['svt:name'], '阿尔托莉雅');
  assert.equal(enRec?.targetLang, 'en-US');
  assert.equal(enRec?.fields['svt:name'], 'Altria Pendragon');

  // Toggling / deleting en-US does NOT touch zh-CN cache
  const disabledEn = await setAiTranslationEnabled('servant', 100100, false, 'en-US');
  assert.equal(disabledEn?.enabled, false);
  assert.equal((await fetchAiTranslation('servant', 100100, 'zh-CN'))?.enabled, true);

  await deleteAiTranslation('servant', 100100, 'en-US');
  assert.equal(await fetchAiTranslation('servant', 100100, 'en-US'), null);
  assert.equal(
    (await fetchAiTranslation('servant', 100100, 'zh-CN'))?.fields['svt:name'],
    '阿尔托莉雅',
  );
});

test('translateServantAllWithAi forwards explicit region and lang to fetchServantLore', async () => {
  installMemoryLocalStorage();
  const { translateServantAllWithAi } = wikiAiTranslate;
  const loreCalls: Array<{ id: number; forceRefresh?: boolean; opts?: WikiDetailFetchOptions }> = [];
  const emptyLore: WikiServantLore = {
    profiles: [],
    voiceGroups: [],
  };

  try {
    await translateServantAllWithAi({
      detail: makeMinimalServantDetail(901200),
      region: 'jp',
      lang: 'en-US',
      fetchLoreFn: async (id, forceRefresh, opts) => {
        loreCalls.push({ id, forceRefresh, opts });
        return emptyLore;
      },
    });
  } catch {
    // Expected when local AI host config is not configured in unit test environment
  }

  assert.equal(loreCalls.length, 1);
  assert.equal(loreCalls[0].id, 901200);
  assert.equal(loreCalls[0].forceRefresh, false);
  assert.deepEqual(loreCalls[0].opts, { region: 'jp', lang: 'en-US' });
});
