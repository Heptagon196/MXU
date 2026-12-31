import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendUniqueReminderPolicy,
  buildBattleDraftFromPartyWidget,
  buildReminderSchedulePolicy,
  detectUnclosedRichWidgetFence,
  extractWidgetKindFromCodeClass,
  isReminderAlreadyScheduled,
  parseAiRichWidget,
  parseAiRichWidgetData,
} from '../../src/fgaa/ai/aiRichWidgetsCore';
import {
  formatEntityMarkdownLink,
  isAllowedMarkdownHref,
  parseFgaaDeepLink,
} from '../../src/fgaa/ai/fgaaDeepLinks';
import { resolveAndSortMaterialsByRarity } from '../../src/fgaa/ai/materialStripCore';
import { renderSafeMarkdownHtml } from '../../src/fgaa/ai/safeMarkdownCore';
import { validateFga } from '../../src/fgaa/battleLibrary';
import { readChaldeaConfig } from '../../src/fgaa/chaldeaConfig';
import { useShellNavigationStore } from '../../src/fgaa/shellNavigationStore';

test('SafeMarkdown disables single-tilde strikethrough while preserving double-tilde strikethrough', () => {
  const dateRanges =
    '近期节奏：1/23 ~ 2/13 花神节，4/25 ~ 5/16 安条克击退战，预算约 ~10 个金苹果到 ~20 个金苹果。';
  const html = renderSafeMarkdownHtml(dateRanges);
  assert.equal(html.includes('<del>'), false, `single-tilde must never produce <del>: ${html}`);
  assert.equal(html.includes('1/23 ~ 2/13'), true);
  assert.equal(html.includes('4/25 ~ 5/16'), true);

  const explicitStrike = '保留方案，~~已废弃方案~~ 改为新轴。';
  const strikeHtml = renderSafeMarkdownHtml(explicitStrike);
  assert.equal(
    strikeHtml.includes('<del>已废弃方案</del>'),
    true,
    `double-tilde must still produce <del>: ${strikeHtml}`,
  );
});

test('parseFgaaDeepLink handles FGO entities (ID and name), in-app pages, follow-up actions, and rejects unsafe URIs', () => {
  assert.deepEqual(parseFgaaDeepLink('fgaa://servant/105600'), {
    type: 'entity',
    entityKind: 'servant',
    id: 105600,
    rawTarget: '105600',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://item/%E4%B8%96%E7%95%8C%E6%A0%91%E4%B9%8B%E7%A7%8D'), {
    type: 'entity',
    entityKind: 'item',
    id: null,
    rawTarget: '世界树之种',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://ce/48'), {
    type: 'entity',
    entityKind: 'craftEssence',
    id: 48,
    rawTarget: '48',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://mc/100'), {
    type: 'entity',
    entityKind: 'mysticCode',
    id: 100,
    rawTarget: '100',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://cc/80001'), {
    type: 'entity',
    entityKind: 'commandCode',
    id: 80001,
    rawTarget: '80001',
  });

  assert.deepEqual(parseFgaaDeepLink('fgaa://page/chaldea/items?q=%E5%87%B6%E9%AA%A8'), {
    type: 'page',
    page: 'chaldea',
    chaldeaRoute: 'items',
    chaldeaSearch: '凶骨',
    routeKey: 'chaldea_items',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://page/laplace'), {
    type: 'page',
    page: 'chaldea',
    chaldeaRoute: 'laplace',
    routeKey: 'laplace',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://page/battle'), {
    type: 'page',
    page: 'battle',
    routeKey: 'battle',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://page/ai/plans'), {
    type: 'page',
    page: 'assistant',
    assistantSubTab: 'plans',
    routeKey: 'ai_plans',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://page/settings/sync'), {
    type: 'page',
    page: 'settings',
    settingsSection: 'fgaa-sync',
    routeKey: 'settings_sync',
  });
  assert.deepEqual(parseFgaaDeepLink('fgaa://action/ask?q=%E5%B8%AE%E6%88%91%E7%AE%97%E5%87%B6%E9%AA%A8%E7%BC%BA%E5%8F%A3'), {
    type: 'ask',
    prompt: '帮我算凶骨缺口',
  });

  // Security rejections
  assert.equal(parseFgaaDeepLink('javascript:alert(1)'), null);
  assert.equal(parseFgaaDeepLink('file:///C:/Windows/win.ini'), null);
  assert.equal(parseFgaaDeepLink('fgaa://exec/rm'), null);
  assert.equal(isAllowedMarkdownHref('https://fgo.wiki/w/首页'), true);
  assert.equal(isAllowedMarkdownHref('fgaa://item/6503'), true);
  assert.equal(isAllowedMarkdownHref('javascript:alert(1)'), false);
  assert.equal(isAllowedMarkdownHref('data:text/html,<script>alert(1)</script>'), false);
});

test('SafeMarkdown preserves fgaa:// links in rendered HTML while stripping dangerous scripts', () => {
  const md =
    '箱内素材：[世界树之种](fgaa://item/6505)，详情见 [图鉴](fgaa://page/chaldea) 或 <script>alert(1)</script>[危险](javascript:alert(1))。';
  const html = renderSafeMarkdownHtml(md);
  assert.equal(html.includes('href="fgaa://item/6505"'), true, `expected fgaa item href in: ${html}`);
  assert.equal(html.includes('href="fgaa://page/chaldea"'), true, `expected fgaa page href in: ${html}`);
  assert.equal(html.includes('<script>'), false);
});

test('useShellNavigationStore deep-link actions update pendingWikiTarget and pendingAiPrompt', () => {
  const store = useShellNavigationStore.getState();
  store.navigateToWikiTarget({ detail: { kind: 'item', id: 6505 } });
  let s = useShellNavigationStore.getState();
  assert.equal(s.page, 'chaldea');
  assert.equal(s.chaldeaRoute, 'items');
  assert.equal(s.pendingWikiTarget?.detail?.kind, 'item');
  assert.equal(s.pendingWikiTarget?.detail?.id, 6505);
  s.clearPendingWikiTarget();
  assert.equal(useShellNavigationStore.getState().pendingWikiTarget, null);

  s.openAiWithPrompt('帮我算一下世界树之种缺口', { autoSend: true });
  s = useShellNavigationStore.getState();
  assert.equal(s.page, 'assistant');
  assert.equal(s.assistantSubTab, 'chat');
  assert.equal(s.pendingAiPrompt?.text, '帮我算一下世界树之种缺口');
  assert.equal(s.pendingAiPrompt?.autoSend, true);
  s.clearPendingAiPrompt();
  assert.equal(useShellNavigationStore.getState().pendingAiPrompt, null);
});

test('aiRichWidgetsCore parses fgaa-party, fgaa-materials, and fgaa-reminders widgets cleanly', () => {
  const partyJson = JSON.stringify({
    title: '圣诞 90++ 6加成 3T',
    questName: '圣诞最终本 90++',
    questId: 94099901,
    mysticCode: '决战用迦勒底制服',
    notes: 'T1 开全技能，T3 换奥伯龙补足伤害。',
    slots: [
      {
        role: '主手',
        servantId: 105600,
        servantName: '美杜莎(Saber)',
        ceId: 48,
        ceName: '黑之圣杯',
        ceMlb: true,
        npLevel: 2,
        skills: [10, 10, 10],
      },
      { role: '辅助', servantName: '斯卡蒂', ceName: '活动加成礼装', skills: '10/10/10' },
      { role: '好友助战', servantName: 'Ruler 斯卡蒂', npLevel: 1 },
      { role: '后排拐', servantName: '奥伯龙', skills: '10/10/10' },
      { role: '羁绊位', servantName: '玛修' },
      { role: '羁绊位', servantName: '安哥拉曼纽' },
      { role: '溢出位', servantName: '应被截断' },
    ],
  });
  const party = parseAiRichWidgetData('fgaa-party', partyJson);
  assert.ok(party && party.kind === 'fgaa-party');
  assert.equal(party.title, '圣诞 90++ 6加成 3T');
  assert.equal(party.questId, 94099901);
  assert.equal(party.slots.length, 6, 'party slots must be capped at 6');
  assert.equal(party.slots[0].skills, '10/10/10');
  assert.equal(party.slots[0].ceMlb, true);
  assert.equal(party.slots[2].isSupport, true);

  const draft = buildBattleDraftFromPartyWidget(party, {
    region: 'cn',
    draftNamePrefix: '[AI]',
  });
  assert.doesNotThrow(() => validateFga(draft));
  assert.equal(draft.autoskill_name, '[AI] 圣诞 90++ 6加成 3T');
  assert.equal(draft.autoskill_cmd, '');
  const chaldea = readChaldeaConfig(draft);
  assert.equal(chaldea.kind, 'ready');
  if (chaldea.kind === 'ready') {
    assert.equal(chaldea.value.region, 'cn');
    assert.equal(chaldea.value.quest?.id, 94099901);
    assert.equal(chaldea.value.formation?.supportSlot, 2);
    assert.equal(chaldea.value.formation?.slots[0]?.svtId, 105600);
    assert.equal(chaldea.value.formation?.slots[0]?.ceId, 48);
    assert.deepEqual(chaldea.value.formation?.slots[0]?.skillLvs, [10, 10, 10]);
  }

  const materialsJson = JSON.stringify({
    title: '重点养成缺口',
    items: [
      { itemId: 6503, name: '凶骨', owned: 40, required: 200, sourceHint: '12月无限池' },
      { itemId: 6505, name: '世界树之种', owned: 60, required: 60, deficit: 0, sourceHint: '已刷满' },
      { name: '虚影之尘', required: 100, deficit: 25 },
    ],
  });
  const materials = parseAiRichWidgetData('fgaa-materials', materialsJson);
  assert.ok(materials && materials.kind === 'fgaa-materials');
  assert.equal(materials.items.length, 3);
  assert.equal(materials.items[0].deficit, 160);
  assert.equal(materials.items[0].progressPct, 20);
  assert.equal(materials.items[1].deficit, 0);
  assert.equal(materials.items[1].progressPct, 100);
  assert.equal(materials.items[2].owned, 75);
  assert.equal(materials.items[2].progressPct, 75);

  const remindersJson = JSON.stringify({
    title: '千里眼活动提醒',
    reminders: [
      {
        name: '圣诞无限池开启',
        eventName: '圣诞 2026',
        date: '2026/12/5',
        time: '9:30',
        note: '留好 80 个金苹果',
      },
      {
        name: '重复条目应被去重',
        date: '2026-12-05',
        time: '09:30',
      },
      {
        name: '圣诞无限池开启',
        date: '2026-12-05',
        time: '09:30',
      },
      {
        name: '春季击退战（预计）',
        date: '2027年3月下旬',
        note: '具体以公告为准',
      },
    ],
  });
  const reminders = parseAiRichWidgetData('fgaa-reminders', remindersJson);
  assert.ok(reminders && reminders.kind === 'fgaa-reminders');
  assert.equal(reminders.reminders.length, 3, 'duplicate reminder inside same payload must be deduplicated');
  assert.equal(reminders.reminders[0].oneShotDate, '2026-12-05');
  assert.equal(reminders.reminders[0].time, '09:30');
  assert.equal(reminders.reminders[2].oneShotDate, undefined);
  assert.equal(reminders.reminders[2].date, '2027年3月下旬');
  assert.equal(reminders.reminders[2].time, '20:00');
});

test('aiRichWidgetsCore handles streaming incomplete JSON, malformed JSON, and fence detection without throwing', () => {
  assert.equal(extractWidgetKindFromCodeClass('language-fgaa-party'), 'fgaa-party');
  assert.equal(extractWidgetKindFromCodeClass('hljs language-fgaa-materials'), 'fgaa-materials');
  assert.equal(extractWidgetKindFromCodeClass('language-fgaa-reminders'), 'fgaa-reminders');
  assert.equal(extractWidgetKindFromCodeClass('language-json'), null);
  assert.equal(extractWidgetKindFromCodeClass(null), null);

  // Streaming unclosed fence
  const streamingMd = '推荐编队如下：\n```fgaa-party\n{"title": "90++", "slots": [{"role": "主手"';
  assert.equal(detectUnclosedRichWidgetFence(streamingMd), 'fgaa-party');
  assert.deepEqual(
    parseAiRichWidget('fgaa-party', '{"title": "90++", "slots": [{"role": "主手"'),
    { status: 'incomplete' },
  );
  assert.equal(parseAiRichWidgetData('fgaa-party', '{"title": "90++", "slots": ['), null);

  // Closed fence
  const closedMd = '```fgaa-materials\n{"items":[{"name":"凶骨","required":10}]}\n```';
  assert.equal(detectUnclosedRichWidgetFence(closedMd), null);
  assert.equal(detectUnclosedRichWidgetFence('```json\n{"a": 1'), null);

  // Truly malformed payloads
  assert.deepEqual(parseAiRichWidget('fgaa-party', 'not json at all'), { status: 'invalid' });
  assert.deepEqual(parseAiRichWidget('fgaa-party', '{"title":"空编队","slots":[]}'), {
    status: 'invalid',
  });
  // Drop-only material list (no required/deficit) is valid with hasQuantities=false
  const dropOnly = parseAiRichWidget('fgaa-materials', '{"items":[{"name":"无数量"},"凶骨"]}');
  assert.equal(dropOnly.status, 'ok');
  if (dropOnly.status === 'ok' && dropOnly.data.kind === 'fgaa-materials') {
    assert.equal(dropOnly.data.hasQuantities, false);
    assert.equal(dropOnly.data.items.length, 2);
  }
  assert.deepEqual(parseAiRichWidget('fgaa-materials', '{"items":[]}'), { status: 'invalid' });
  assert.deepEqual(parseAiRichWidget('fgaa-materials', '{"items":[{}]}'), { status: 'invalid' });
  assert.deepEqual(parseAiRichWidget('fgaa-reminders', '[]'), { status: 'invalid' });
  assert.equal(parseAiRichWidgetData('fgaa-reminders', '{bad json}'), null);
});

test('aiRichWidgetsCore and SafeMarkdown sanitize XSS payloads in rich widget blocks', () => {
  const xssPartyMd = [
    '```fgaa-party',
    JSON.stringify({
      title: '<script>alert(1)</script>90++ 编队<img src=x onerror=alert(2)>',
      questName: 'javascript:alert(3) 关卡',
      notes: '<b>说明</b><iframe src="evil"></iframe>正常备注',
      slots: [{ role: '主手<svg onload=alert(4)>', servantName: '呆毛王<script>x()</script>' }],
    }),
    '```',
  ].join('\n');

  const html = renderSafeMarkdownHtml(xssPartyMd);
  assert.equal(html.includes('class="language-fgaa-party"'), true);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<iframe'), false);

  const parsed = parseAiRichWidgetData(
    'fgaa-party',
    JSON.stringify({
      title: '<script>alert(1)</script>90++ 编队<img src=x onerror=alert(2)>',
      questName: 'javascript:alert(3) 关卡',
      notes: '<b>说明</b><iframe src="evil"></iframe>正常备注',
      slots: [{ role: '主手<svg onload=alert(4)>', servantName: '呆毛王<script>x()</script>' }],
    }),
  );
  assert.ok(parsed && parsed.kind === 'fgaa-party');
  assert.equal(parsed.title.includes('<script>'), false);
  assert.equal(parsed.title.includes('<img'), false);
  assert.equal(parsed.questName?.toLowerCase().includes('javascript:'), false);
  assert.equal(parsed.notes?.includes('<iframe'), false);
  assert.equal(parsed.slots[0].role.includes('<svg'), false);
  assert.equal(parsed.slots[0].servantName, '呆毛王');
});

test('reminder schedule policy builder and deduplication prevent duplicate notify entries', () => {
  const widget = parseAiRichWidgetData(
    'fgaa-reminders',
    JSON.stringify({
      reminders: [
        {
          name: '无限池开刷',
          eventName: '圣诞无限池',
          date: '2026-12-10',
          time: '20:00',
          note: '提前清体力',
        },
      ],
    }),
  );
  assert.ok(widget && widget.kind === 'fgaa-reminders');
  const item = widget.reminders[0];

  const policy = buildReminderSchedulePolicy(item, {
    policyName: `活动提醒：${item.name}`,
    notificationTitle: `FGO 活动提醒 · ${item.name}`,
    notificationBody: item.note ?? item.name,
  });
  assert.equal(policy.actionType, 'notify');
  assert.equal(policy.oneShotDate, '2026-12-10');
  assert.deepEqual(policy.times, ['20:00']);
  assert.equal(policy.enabled, true);

  assert.equal(isReminderAlreadyScheduled(item, []), false);

  const first = appendUniqueReminderPolicy([], policy, item);
  assert.equal(first.added, true);
  assert.equal(first.policies.length, 1);
  assert.equal(isReminderAlreadyScheduled(item, first.policies), true);

  // Second click must deduplicate cleanly
  const second = appendUniqueReminderPolicy(first.policies, policy, item);
  assert.equal(second.added, false);
  assert.equal(second.policies.length, 1);

  // Even a manually created equivalent notify policy (different id) should be detected as already scheduled
  const manualDuplicate = {
    ...policy,
    id: 'manual_policy_1',
    name: '活动提醒：无限池开刷',
  };
  assert.equal(isReminderAlreadyScheduled(item, [manualDuplicate]), true);
});

test('fgaa://mooncell deep links and inAppWebViewer store enforce http/https safety', () => {
  const mcSearch = parseFgaaDeepLink('fgaa://mooncell/终章');
  assert.deepEqual(mcSearch, {
    type: 'web',
    url: 'https://fgo.wiki/index.php?search=%E7%BB%88%E7%AB%A0&go=Go',
    site: 'mooncell',
    title: '终章',
  });
  const mcExact = parseFgaaDeepLink('fgaa://mooncell/w/第2部_终章');
  assert.deepEqual(mcExact, {
    type: 'web',
    url: 'https://fgo.wiki/w/%E7%AC%AC2%E9%83%A8_%E7%BB%88%E7%AB%A0',
    site: 'mooncell',
    title: '第2部_终章',
  });
  assert.equal(isAllowedMarkdownHref('fgaa://mooncell/终章'), true);

  const store = useShellNavigationStore.getState();
  store.closeInAppWebViewer();
  store.openInAppWebViewer('javascript:alert(1)', 'XSS');
  assert.equal(useShellNavigationStore.getState().inAppWebViewer, null);

  store.openInAppWebViewer('https://fgo.wiki/w/%E7%BB%88%E7%AB%A0', '终章');
  assert.equal(
    useShellNavigationStore.getState().inAppWebViewer?.url,
    'https://fgo.wiki/w/%E7%BB%88%E7%AB%A0',
  );
  store.closeInAppWebViewer();
  assert.equal(useShellNavigationStore.getState().inAppWebViewer, null);
});

test('resolveAndSortMaterialsByRarity sorts gold -> silver -> bronze -> common and deduplicates', () => {
  const wikiItems = [
    {
      id: 6516,
      nameCn: '凶骨',
      nameJp: '凶骨',
      nameEn: 'Evil Bone',
      aliases: [],
      rarity: 1,
      itemType: 'skillLvUp',
      category: 'material',
      icon: 'https://example.com/bone.png',
      detail: '',
      priority: 10,
    },
    {
      id: 6502,
      nameCn: '世界树之种',
      nameJp: '世界樹の種',
      nameEn: 'Seed of Yggdrasil',
      aliases: [],
      rarity: 2,
      itemType: 'skillLvUp',
      category: 'material',
      icon: 'https://example.com/seed.png',
      detail: '',
      priority: 5,
    },
    {
      id: 6517,
      nameCn: '蛮神心脏',
      nameJp: '蛮神の心臓',
      nameEn: 'Heart of the Foreign God',
      aliases: [],
      rarity: 3,
      itemType: 'skillLvUp',
      category: 'material',
      icon: 'https://example.com/heart.png',
      detail: '',
      priority: 3,
    },
    {
      id: 6507,
      nameCn: '混沌之爪',
      nameJp: '混沌の爪',
      nameEn: 'Claw of Chaos',
      aliases: [],
      rarity: 3,
      itemType: 'skillLvUp',
      category: 'material',
      icon: 'https://example.com/claw.png',
      detail: '',
      priority: 1,
    },
  ];

  const sorted = resolveAndSortMaterialsByRarity(
    [
      { itemId: 6516, name: '凶骨' },
      { itemId: 6502, name: '世界树之种' },
      { name: '蛮神心脏' },
      { itemId: 6507, name: '混沌之爪' },
      { name: '凶骨' }, // duplicate
    ],
    wikiItems,
    'zh-CN',
  );

  assert.equal(sorted.length, 4);
  assert.deepEqual(
    sorted.map((s) => `${s.name}:${s.rarityTier}`),
    ['混沌之爪:gold', '蛮神心脏:gold', '世界树之种:silver', '凶骨:bronze'],
  );
});

test('resolvePartyWidgetQuestRefCore aborts stalled catalog lookups within timeout and falls back cleanly', async () => {
  const { resolvePartyWidgetQuestRefCore, PARTY_WIDGET_CATALOG_TIMEOUT_MS } = await import(
    '../../src/fgaa/ai/aiRichWidgetsCore.ts'
  );
  assert.ok(PARTY_WIDGET_CATALOG_TIMEOUT_MS > 0 && PARTY_WIDGET_CATALOG_TIMEOUT_MS <= 3000);

  // 1. Explicit questId + stalled catalog lookup -> aborts signal and falls back to phase 1
  let abortedForId = false;
  const startedAt = Date.now();
  const fallbackRef = await resolvePartyWidgetQuestRefCore(
    { questId: 94095012, questName: '安条克击退战 90++' },
    'cn',
    (_query, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            abortedForId = true;
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      }),
    40,
  );
  assert.equal(abortedForId, true, 'timeout must abort underlying catalog lookup signal');
  assert.ok(Date.now() - startedAt < 1000, 'fallback must resolve promptly after timeout');
  assert.deepEqual(fallbackRef, {
    questId: 94095012,
    phase: 1,
    enemyHash: null,
    questName: '安条克击退战 90++',
  });

  // 2. Quest name only + stalled lookup -> aborts signal and returns null without hanging
  let abortedForName = false;
  const nameRef = await resolvePartyWidgetQuestRefCore(
    { questName: '冬木 X-C' },
    'cn',
    (_query, signal) =>
      new Promise(() => {
        signal?.addEventListener(
          'abort',
          () => {
            abortedForName = true;
          },
          { once: true },
        );
      }),
    40,
  );
  assert.equal(abortedForName, true);
  assert.equal(nameRef, null);

  // 3. Fast catalog response -> preserves resolved phase from catalog
  const resolved = await resolvePartyWidgetQuestRefCore(
    { questId: 94095012, questName: '安条克击退战 90++' },
    'cn',
    async () => ({
      entries: [
        {
          id: 94095012,
          name: '安条克击退战 90++',
          originalName: '安条克击退战 90++',
          aliases: [],
          phases: [1, 2, 3],
          phasesWithEnemies: [1, 3],
        },
      ],
    }),
    500,
  );
  assert.deepEqual(resolved, {
    questId: 94095012,
    phase: 3,
    enemyHash: null,
    questName: '安条克击退战 90++',
  });
});

test('formatEntityMarkdownLink formats valid fgaa:// entity links and escapes brackets', () => {
  assert.equal(
    formatEntityMarkdownLink('servant', 504500, '阿尔托莉雅·卡斯特'),
    '[阿尔托莉雅·卡斯特](fgaa://servant/504500)',
  );
  assert.equal(
    formatEntityMarkdownLink('craftEssence', 48, '黑之圣杯'),
    '[黑之圣杯](fgaa://ce/48)',
  );
  assert.equal(
    formatEntityMarkdownLink('item', 6516, '凶骨'),
    '[凶骨](fgaa://item/6516)',
  );
  assert.equal(
    formatEntityMarkdownLink('mysticCode', 100, '决战用迦勒底制服'),
    '[决战用迦勒底制服](fgaa://mc/100)',
  );
  assert.equal(
    formatEntityMarkdownLink('commandCode', 840001, '白蔷薇的新娘'),
    '[白蔷薇的新娘](fgaa://cc/840001)',
  );
  assert.equal(
    formatEntityMarkdownLink('servant', 100100, '阿尔托莉雅[Alter]'),
    '[阿尔托莉雅〔Alter〕](fgaa://servant/100100)',
  );
  assert.equal(formatEntityMarkdownLink('quest', 94095012, '90++'), null);
});
