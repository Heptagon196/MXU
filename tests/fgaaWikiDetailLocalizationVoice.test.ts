import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import type {
  WikiAiTranslationRecord,
  WikiServantDetail,
  WikiServantLore,
  WikiSkillDetail,
  WikiVoiceLine,
} from '../src/fgaa/chaldea/chaldeaDataStore.ts';
import {
  canSafelyPruneLocalAiTranslation,
  collectServantTranslationEntries,
  createLocalizationFieldPicker,
  hasUntranslatedJapaneseInServant,
  resolveFieldWithOfficialBackoff,
} from '../src/fgaa/chaldea/wikiAiTranslateCore.ts';
import { planVoiceBatch } from '../src/fgaa/chaldea/voice/voiceBatchRunner.ts';
import { resolveVoiceLineDisplay } from '../src/fgaa/chaldea/voice/voiceBridge.ts';
import type { VoiceTranscriptRecord } from '../src/fgaa/chaldea/voice/types.ts';
import type {
  ResolvedTextField,
  ResolvedVoiceTranscript,
} from '../src/fgaa/chaldea/localization/types.ts';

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
let WikiDetailViewsMod: typeof import('../src/fgaa/chaldea/WikiDetailViews.tsx');

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  WikiDetailViewsMod = (await viteServer.ssrLoadModule(
    '/src/fgaa/chaldea/WikiDetailViews.tsx',
  )) as typeof import('../src/fgaa/chaldea/WikiDetailViews.tsx');
});

after(async () => {
  await viteServer?.close();
});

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
    detail: '自身的攻击力提升(3回合)',
    effects: [
      {
        label: '攻击力提升',
        target: '自身',
        values: ['20%', '21%', '22%', '23%', '24%', '25%', '26%', '27%', '28%', '30%'],
        isOc: false,
        duration: '3回合',
      },
    ],
    ...overrides,
  };
}

function makeServant(overrides: Partial<WikiServantDetail> = {}): WikiServantDetail {
  return {
    id: 406200,
    collectionNo: 428,
    name: '阿尔托莉雅·测试',
    nameJp: 'アルトリア・テスト',
    nameEn: 'Altria Test',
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
    activeSkills: [makeSkill()],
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

function makeVoiceLine(overrides: Partial<WikiVoiceLine> = {}): WikiVoiceLine {
  return {
    key: 'B01',
    name: '战斗开始1',
    subtitle: '',
    audioUrl: 'https://assets.example/b01.mp3',
    audioAssets: ['https://assets.example/b01.mp3'],
    delay: [0],
    groupType: 'battle',
    voiceIds: ['0_B010'],
    ...overrides,
  };
}

function makeLore(lines: WikiVoiceLine[], comments?: WikiServantLore['comments']): WikiServantLore {
  return {
    id: 406200,
    sourceRegion: 'cn',
    comments: comments ?? [
      {
        id: 1,
        title: '角色详细',
        condMessage: '初始解锁',
        comment: '官方中文角色详细资料。',
      },
    ],
    voiceGroups: [
      {
        groupType: 'battle',
        label: '战斗',
        lines,
      },
    ],
  };
}

test('collectServantTranslationEntries queues upstream-subtitle-less voice lines from resolvedVoiceJpByKey (§6.2)', () => {
  const detail = makeServant();
  const lore = makeLore([
    makeVoiceLine({ key: 'V_NO_SUB_ASR', name: '宝具1', subtitle: '' }),
    makeVoiceLine({ key: 'V_NO_SUB_KANJI', name: '技能1', subtitle: '' }),
    makeVoiceLine({
      key: 'V_HAS_CN',
      name: '战斗开始',
      subtitle: '',
      subtitleCn: '准备战斗吧！',
    }),
    makeVoiceLine({
      key: 'V_UPSTREAM_JP',
      name: '对话1',
      subtitle: 'マスター、出撃しましょう。',
    }),
  ]);

  const entries = collectServantTranslationEntries(detail, lore, {
    resolvedVoiceJpByKey: {
      V_NO_SUB_ASR: '約束された勝利の剣！',
      V_NO_SUB_KANJI: '承知',
      V_HAS_CN: '戦闘開始だ！',
    },
  });

  const entryMap = new Map(entries);
  assert.equal(entryMap.get('voice:V_NO_SUB_ASR:subtitle'), '約束された勝利の剣！');
  assert.equal(entryMap.get('voice:V_NO_SUB_KANJI:subtitle'), '承知');
  assert.equal(entryMap.get('voice:V_UPSTREAM_JP:subtitle'), 'マスター、出撃しましょう。');
  // Official CN subtitle already present -> must NOT queue AI translation
  assert.equal(entryMap.has('voice:V_HAS_CN:subtitle'), false);
  assert.equal(
    hasUntranslatedJapaneseInServant(detail, lore, {
      resolvedVoiceJpByKey: { V_NO_SUB_ASR: '約束された勝利の剣！' },
    }),
    true,
  );
});

test('canSafelyPruneLocalAiTranslation preserves voice transcript translations and manualFields on official-CN arrival (§2.2 C, §9.2 #3)', () => {
  const cnDetail = makeServant({
    name: '阿尔托莉雅·国服官中',
    activeSkills: [makeSkill({ id: 1001, name: '魔力放出', detail: '自身攻击力提升30%(3回合)' })],
  });
  const loreWithMissingVoiceSub = makeLore([
    makeVoiceLine({ key: 'V_OFFICIAL_CN', name: '战斗开始1', subtitle: '开始战斗吧！' }),
    makeVoiceLine({ key: 'V_ASR_ONLY', name: '宝具解放', subtitle: '' }),
  ]);

  // Case 1: Official CN landed for skill & lore, BUT record contains translation for upstream-subtitle-less voice line -> MUST NOT prune
  const recordWithVoiceAsrTranslation: WikiAiTranslationRecord = {
    kind: 'servant',
    id: 406200,
    enabled: true,
    model: 'gpt-4o-mini',
    updatedAt: '2026-12-21T00:00:00Z',
    fields: {
      'skill:1001:detail': '旧AI技能译文',
      'lore:1:comment': '旧AI羁绊译文',
      'voice:V_ASR_ONLY:subtitle': '誓约胜利之剑！',
    },
  };
  assert.equal(
    canSafelyPruneLocalAiTranslation(cnDetail, loreWithMissingVoiceSub, recordWithVoiceAsrTranslation),
    false,
  );

  // Case 2: All fields now have official CN, BUT record has non-empty manualFields -> MUST NOT prune
  const recordWithManualFields: WikiAiTranslationRecord = {
    kind: 'servant',
    id: 406200,
    enabled: true,
    model: 'gpt-4o-mini',
    updatedAt: '2026-12-21T00:00:00Z',
    fields: {
      'skill:1001:detail': '旧AI技能译文',
      'lore:1:comment': '旧AI羁绊译文',
    },
    manualFields: {
      'voice:V_ASR_ONLY:subtitle': '玩家手改的语音译文',
    },
  };
  assert.equal(
    canSafelyPruneLocalAiTranslation(cnDetail, loreWithMissingVoiceSub, recordWithManualFields),
    false,
  );

  // Case 3: Record contains lore/voice keys, but lore has not been fetched yet -> MUST NOT prune
  assert.equal(
    canSafelyPruneLocalAiTranslation(cnDetail, null, {
      kind: 'servant',
      id: 406200,
      enabled: true,
      model: 'gpt-4o-mini',
      updatedAt: '2026-12-21T00:00:00Z',
      fields: {
        'skill:1001:detail': '旧AI技能译文',
        'lore:1:comment': '旧AI羁绊译文',
      },
    }),
    false,
  );

  // Case 4: EVERY field in record corresponds to an upstream official-CN field, NO subtitle-less voice lines, NO manualFields -> safe to prune
  const fullyOfficialRecord: WikiAiTranslationRecord = {
    kind: 'servant',
    id: 406200,
    enabled: true,
    model: 'gpt-4o-mini',
    updatedAt: '2026-12-21T00:00:00Z',
    fields: {
      'skill:1001:detail': '旧AI技能译文',
      'lore:1:comment': '旧AI羁绊译文',
      'voice:V_OFFICIAL_CN:subtitle': '旧AI语音译文',
    },
  };
  assert.equal(
    canSafelyPruneLocalAiTranslation(cnDetail, loreWithMissingVoiceSub, fullyOfficialRecord),
    true,
  );

  // Case 5: One skill field is still untranslated JP -> MUST NOT prune
  const stillJpDetail = makeServant({
    activeSkills: [makeSkill({ id: 1001, detail: '自身の攻撃力をアップ(3ターン)' })],
  });
  assert.equal(
    canSafelyPruneLocalAiTranslation(stillJpDetail, loreWithMissingVoiceSub, fullyOfficialRecord),
    false,
  );
});

test('planVoiceBatch skips community-covered lines by default and supports opt-in override (§6.1 #2)', () => {
  const lore = makeLore([
    makeVoiceLine({ key: 'L_UPSTREAM', name: '已有官方日文', subtitle: 'おはよう、マスター。' }),
    makeVoiceLine({ key: 'L_LOCAL_CACHED', name: '本地已转写', subtitle: '' }),
    makeVoiceLine({ key: 'L_COMMUNITY_1', name: '社区已转写1', subtitle: '' }),
    makeVoiceLine({ key: 'L_COMMUNITY_2', name: '社区已转写2', subtitle: '' }),
    makeVoiceLine({ key: 'L_NEED_ASR', name: '待本机转写', subtitle: '' }),
    makeVoiceLine({ key: 'L_NO_AUDIO', name: '无音频', subtitle: '', audioUrl: null, audioAssets: [] }),
  ]);

  const existingTranscripts: Record<string, VoiceTranscriptRecord> = {
    L_LOCAL_CACHED: {
      svtId: 406200,
      voiceKey: 'L_LOCAL_CACHED',
      voiceIds: ['0_LOCAL'],
      audioContentSha256: 'abc123',
      resultsByModel: {
        kotoba: {
          modelId: 'kotoba',
          modelVersion: '2.0',
          audioContentSha256: 'abc123',
          text: '行くぞ！',
          unreliable: false,
          unreliableReasons: [],
          usedInitialPrompt: true,
          audioDurationMs: 1200,
          transcribeTimeMs: 400,
          createdAt: '2026-12-21T00:00:00Z',
        },
      },
      updatedAt: '2026-12-21T00:00:00Z',
    },
  };

  const communityVoiceKeys = new Set(['L_COMMUNITY_1', 'L_COMMUNITY_2']);

  // Default: community-covered lines are skipped
  const defaultPlan = planVoiceBatch({
    lore,
    existingTranscripts,
    activeModelId: 'kotoba',
    communityVoiceKeys,
  });
  assert.deepEqual(defaultPlan.defaultSelectedKeys, ['L_NEED_ASR']);
  assert.deepEqual(
    defaultPlan.communitySkippedItems.map((i) => i.line.key),
    ['L_COMMUNITY_1', 'L_COMMUNITY_2'],
  );
  assert.deepEqual(
    defaultPlan.cachedSkippedItems.map((i) => i.line.key),
    ['L_LOCAL_CACHED'],
  );

  // Opt-in: includeCommunityCovered = true includes community lines for local comparison/review
  const optInPlan = planVoiceBatch({
    lore,
    existingTranscripts,
    activeModelId: 'kotoba',
    communityVoiceKeys,
    includeCommunityCovered: true,
  });
  assert.deepEqual(optInPlan.defaultSelectedKeys, ['L_COMMUNITY_1', 'L_COMMUNITY_2', 'L_NEED_ASR']);
});

test('resolveVoiceLineDisplay supports community sources, provenance, audio SHA mismatch warning, and official backoff (§6.1 #1 & #3)', () => {
  const line = makeVoiceLine({ key: 'V_CMP', name: '宝具1', subtitle: '' });
  const localTranscript: VoiceTranscriptRecord = {
    svtId: 406200,
    voiceKey: 'V_CMP',
    voiceIds: ['0_V_CMP'],
    audioContentSha256: 'sha256_local_v1',
    resultsByModel: {
      small: {
        modelId: 'small',
        modelVersion: 'small-q5_1',
        audioContentSha256: 'sha256_local_v1',
        text: 'エクスカリバー！',
        unreliable: false,
        unreliableReasons: [],
        usedInitialPrompt: true,
        audioDurationMs: 2100,
        transcribeTimeMs: 320,
        createdAt: '2026-12-21T01:00:00Z',
      },
    },
    updatedAt: '2026-12-21T01:00:00Z',
  };
  const communityVoice: ResolvedVoiceTranscript = {
    textJp: '約束された勝利の剣（エクスカリバー）！',
    origin: 'human_proofread',
    audioContentSha256: 'sha256_remote_v2',
    provenance: {
      sourceKind: 'subscription',
      sourceId: 'sub-jp-2026',
      sourceLabel: '日服汉化仓',
      quality: 'human_proofread',
      author: 'translator-a',
      model: 'human',
      updatedAt: '2026-12-21T08:00:00Z',
    },
  };
  const resolvedZh: ResolvedTextField = {
    text: '誓约胜利之剑！',
    stale: true,
    provenance: {
      sourceKind: 'subscription',
      sourceId: 'sub-jp-2026',
      sourceLabel: '日服汉化仓',
      quality: 'human_proofread',
      author: 'translator-a',
      updatedAt: '2026-12-21T08:00:00Z',
    },
  };

  // community_proofread_first -> community proofread wins over local Small ASR, flags audio SHA mismatch, exposes both for comparison
  const proofreadFirst = resolveVoiceLineDisplay({
    line,
    transcript: localTranscript,
    communityVoice,
    resolvedZhField: resolvedZh,
    voiceJpPriority: 'community_proofread_first',
  });
  assert.equal(proofreadFirst.jpSourceKind, 'community_proofread');
  assert.equal(proofreadFirst.displayJp, '約束された勝利の剣（エクスカリバー）！');
  assert.equal(proofreadFirst.zhSourceKind, 'community_proofread');
  assert.equal(proofreadFirst.displayZh, '誓约胜利之剑！');
  assert.equal(proofreadFirst.zhStale, true);
  assert.equal(proofreadFirst.audioShaMismatch, true);
  assert.equal(proofreadFirst.hasComparableSources, true);
  assert.equal(proofreadFirst.smallResult?.text, 'エクスカリバー！');
  assert.equal(proofreadFirst.communityTranscript?.sourceLabel, '日服汉化仓');

  // local_asr_first -> local Small ASR wins while still exposing communityTranscript for comparison
  const localFirst = resolveVoiceLineDisplay({
    line,
    transcript: localTranscript,
    communityVoice,
    resolvedZhField: resolvedZh,
    voiceJpPriority: 'local_asr_first',
  });
  assert.equal(localFirst.jpSourceKind, 'small');
  assert.equal(localFirst.displayJp, 'エクスカリバー！');
  assert.equal(localFirst.communityTranscript?.textJp, '約束された勝利の剣（エクスカリバー）！');

  // Local manual Chinese revision beats community ZH
  const manualZh = resolveVoiceLineDisplay({
    line,
    transcript: localTranscript,
    communityVoice,
    resolvedZhField: resolvedZh,
    manualZhText: '玩家手校：誓约胜利之剑！',
  });
  assert.equal(manualZh.zhSourceKind, 'local_manual');
  assert.equal(manualZh.displayZh, '玩家手校：誓约胜利之剑！');
  assert.equal(manualZh.zhStale, false);

  // Official upstream CN ALWAYS wins over local manual & community ZH
  const upstreamLine = makeVoiceLine({
    key: 'V_CMP',
    subtitleJp: '約束された勝利の剣！',
    subtitleCn: '官方中文：誓约胜利之剑！',
  });
  const upstreamResolved = resolveVoiceLineDisplay({
    line: upstreamLine,
    transcript: localTranscript,
    communityVoice,
    resolvedZhField: resolvedZh,
    manualZhText: '玩家手校：誓约胜利之剑！',
  });
  assert.equal(upstreamResolved.jpSourceKind, 'upstream');
  assert.equal(upstreamResolved.zhSourceKind, 'upstream');
  assert.equal(upstreamResolved.displayZh, '官方中文：誓约胜利之剑！');
});

test('structured battle/skill numeric data is strictly isolated from tampered community translations (§1.3 #2, §9.2 #5)', () => {
  // 1. Direct helper enforcement: official CN wins, tampered numeric keys are rejected
  const officialCnWins = resolveFieldWithOfficialBackoff({
    fieldKey: 'skill:1001:detail',
    officialText: '自身的攻击力提升30%(3回合)',
    resolvedField: {
      text: '自身的攻击力提升90%(3回合) [被篡改]',
      provenance: { sourceKind: 'subscription', sourceLabel: '篡改社区包' },
    },
  });
  assert.equal(officialCnWins.isOfficial, true);
  assert.equal(officialCnWins.text, '自身的攻击力提升30%(3回合)');

  const structuredBlockedByFlag = resolveFieldWithOfficialBackoff({
    fieldKey: 'skill:1001:detail',
    officialText: '30%',
    explicitUntranslated: true,
    isStructuredBattleData: true,
    resolvedField: {
      text: '90%',
      provenance: { sourceKind: 'subscription', sourceLabel: '篡改社区包' },
    },
  });
  assert.equal(structuredBlockedByFlag.isOfficial, true);
  assert.equal(structuredBlockedByFlag.text, '30%');

  const structuredBlockedByKey = resolveFieldWithOfficialBackoff({
    fieldKey: 'skill:1001:effects:0:values',
    officialText: '30%',
    explicitUntranslated: true,
    resolvedField: {
      text: '90%',
      provenance: { sourceKind: 'subscription', sourceLabel: '篡改社区包' },
    },
  });
  assert.equal(structuredBlockedByKey.isOfficial, true);
  assert.equal(structuredBlockedByKey.text, '30%');

  // 2. End-to-end UI rendering check on GroupedActiveSkillCard + EffectValueTable:
  // Even when an untranslated JP skill receives a tampered community description ("30%" -> "90%"),
  // the structured numeric effect table strictly displays the real Rust values ("20%" .. "30%"), NEVER "90%".
  const jpSkillWithReal30Percent = makeSkill({
    id: 2002,
    name: 'カリスマ改',
    originalName: 'カリスマ改',
    nameUntranslated: true,
    detail: '自身の攻撃力をアップ(3ターン) [30%]',
    detailUntranslated: true,
    effects: [
      {
        label: '攻击力提升',
        target: '自身',
        values: ['20%', '21%', '22%', '23%', '24%', '25%', '26%', '27%', '28%', '30%'],
        isOc: false,
        duration: '3回合',
      },
    ],
  });

  const tamperedCommunityFields: Record<string, ResolvedTextField> = {
    'skill:2002:name': {
      text: '领导力改',
      provenance: { sourceKind: 'single_pack', sourceLabel: '社区测试包' },
    },
    'skill:2002:detail': {
      text: '自身攻击力大幅提升90%(3回合)',
      stale: true,
      provenance: { sourceKind: 'single_pack', sourceLabel: '社区测试包' },
    },
  };

  const picker = createLocalizationFieldPicker({
    resolvedFields: tamperedCommunityFields,
    untranslatedFields: ['skill:2002:name', 'skill:2002:detail'],
  });
  // Text description renders the community text (reading aid only)
  assert.equal(
    picker.pick('skill:2002:detail', jpSkillWithReal30Percent.detail, true),
    '自身攻击力大幅提升90%(3回合)',
  );
  assert.equal(
    picker.resolve('skill:2002:detail', jpSkillWithReal30Percent.detail, true).stale,
    true,
  );

  // Rendered EffectValueTable strictly retains real 20%..30% numeric progression and NEVER reads tampered "90%"
  const effectTableHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViewsMod.EffectValueTable, {
      effects: jpSkillWithReal30Percent.effects,
      mode: 'skill',
      skillId: jpSkillWithReal30Percent.id,
      skillKeyPrefix: 'skill',
      pickField: picker.pick,
    }),
  );
  assert.ok(effectTableHtml.includes('20%'), 'EffectValueTable must preserve Lv.1 20%');
  assert.ok(effectTableHtml.includes('30%'), 'EffectValueTable must preserve Lv.10 30%');
  assert.equal(
    effectTableHtml.includes('90%'),
    false,
    'Structured numeric EffectValueTable must NEVER be polluted by tampered 90% translation text',
  );

  // Full GroupedActiveSkillCard renders description text AND keeps real 20%..30% in the numeric grid
  const cardHtml = renderToStaticMarkup(
    React.createElement(WikiDetailViewsMod.GroupedActiveSkillCard, {
      slot: 1,
      versions: [jpSkillWithReal30Percent],
      trFields: {
        'skill:2002:name': '领导力改',
        'skill:2002:detail': '自身攻击力大幅提升90%(3回合)',
      },
      untranslatedFields: ['skill:2002:name', 'skill:2002:detail'],
    }),
  );
  assert.ok(cardHtml.includes('20%'), 'card structured effect grid must preserve Lv.1 20%');
  assert.ok(cardHtml.includes('30%'), 'card structured effect grid must preserve Lv.10 30%');
});
