import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime';
import { createOpenAiHttpTransport } from '../../src/fgaa/ai/hostProxyStream';
import { generateLocalChatRecommendations } from '../../src/fgaa/ai/longTermPlanner';
import {
  buildNonPrivateEnvironmentContext,
  resolveActiveProfileScope,
} from '../../src/fgaa/ai/profileScopeResolver';
import type { AiHostConfig, ProfileScope } from '../../src/fgaa/ai/types';
import type { WebDocument, WebToolsHostBridge } from '../../src/fgaa/ai/webTools';

test('Region context: resolves actual server from active instance and injects ONLY non-private env context to LLM', async () => {
  const instances = [
    {
      id: 'inst_jp_secret_uid_8848',
      name: '日服大号',
      tasks: [
        {
          enabled: true,
          optionValues: {
            fgaa_battle_server: { type: 'select', caseName: 'Jp BFGO' },
          },
        },
      ],
    },
    {
      id: 'inst_na_alt',
      name: 'NA Alt',
      tasks: [
        {
          enabled: true,
          optionValues: {
            fgaa_lottery_server: { type: 'select', caseName: 'En BFGO' },
          },
        },
      ],
    },
  ];

  const jpResolved = resolveActiveProfileScope({
    instances,
    activeInstanceId: 'inst_jp_secret_uid_8848',
  });
  assert.equal(jpResolved.scope.region, 'JP');
  assert.equal(jpResolved.scope.profileId, 'inst_jp_secret_uid_8848');

  const naResolved = resolveActiveProfileScope({
    instances,
    activeInstanceId: 'inst_na_alt',
  });
  assert.equal(naResolved.scope.region, 'NA');

  const overridden = resolveActiveProfileScope({
    instances,
    activeInstanceId: 'inst_jp_secret_uid_8848',
    overrideRegion: 'TW',
  });
  assert.equal(overridden.detectedRegion, 'JP');
  assert.equal(overridden.scope.region, 'TW');

  const envLine = buildNonPrivateEnvironmentContext('JP', new Date(2026, 11, 20, 3, 0, 0));
  assert(envLine.includes('区服=JP'));
  assert(envLine.includes('2026-12-20 03:00:00'));
  assert(!envLine.includes('inst_jp_secret_uid_8848'));

  // End-to-end check: orchestrator injects region/date into system prompt while NEVER leaking profileId
  let capturedSystem = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      capturedSystem = String(payload.messages[0]?.content ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-gpt',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '已按日服核对。' } }],
          usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    const rt = createFgaaAiRuntime();
    const cfg: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [
        {
          id: 'p1',
          name: 'Mock',
          kind: 'openai-compatible',
          baseUrl,
          model: 'mock-gpt',
          enabled: true,
          allowAccountSummary: false,
          supportsTools: true,
          supportsVision: false,
        },
      ],
      plannerModel: { providerId: 'p1', model: 'mock-gpt' },
      executorModel: null,
      maxToolRounds: 4,
      maxSimulationsPerRequest: 20,
      autoCompactionEnabled: true,
      defaultContextWindowTokens: 16384,
      enableExternalMcp: false,
    };

    const res = await rt.orchestrator.run({
      prompt: '当前活动什么时候结束？',
      scope: jpResolved.scope,
      config: cfg,
      grantedTools: ['calendar.search'],
      forbiddenOutboundSubstrings: ['inst_jp_secret_uid_8848', '日服大号'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl }),
    });
    assert.equal(res.status, 'completed');
    assert(capturedSystem.includes('区服=JP'), 'system prompt must inject active game region');
    assert(!capturedSystem.includes('inst_jp_secret_uid_8848'), 'profileId must never leak into system prompt');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('AI-4 web tools: zero search on chat/recs/plans, full search->read->find citation flow, isolated browser fallback, SSRF block, and offline local access', async () => {
  const scope: ProfileScope = { profileId: 'secret_profile_cn_01', region: 'CN' };
  let searchCalls = 0;
  let readCalls = 0;
  let browserCalls = 0;
  let online = true;
  let foreground = true;

  const docStore = new Map<string, WebDocument>();
  const mockBridge: WebToolsHostBridge = {
    search: async (input) => {
      searchCalls += 1;
      assert(!input.query.includes('secret_profile_cn_01'), 'outbound query must never include profileId');
      assert.equal(input.market, 'CN-zh', 'CN scope must default web.search market to CN-zh');
      if (!input.onlineEnabled) {
        return {
          status: 'offline',
          offline: true,
          query: input.query,
          market: input.market,
          queriedAt: '2026-12-20T03:00:00Z',
          hits: [],
          engineReports: [],
          notice: '联网检索已关闭',
        };
      }
      return {
        status: 'ok',
        offline: false,
        query: input.query,
        market: input.market,
        queriedAt: '2026-12-20T03:00:00Z',
        hits: [
          {
            title: '国服春季活动兑换截止公告',
            href: 'https://game.bilibili.com/fgo/news/2026-spring',
            canonicalUrl: 'https://game.bilibili.com/fgo/news/2026-spring',
            body: '活动关卡5月10日关闭，兑换5月17日截止。',
            primaryEngine: 'baidu',
            engineRanks: [
              { engine: 'baidu', rank: 1 },
              { engine: 'sogou', rank: 1 },
            ],
          },
        ],
        engineReports: [
          { engine: 'baidu', outcome: 'success', httpStatus: 200, landingDomain: 'www.baidu.com', resultCount: 1, elapsedMs: 30 },
          { engine: 'sogou', outcome: 'success', httpStatus: 200, landingDomain: 'www.sogou.com', resultCount: 1, elapsedMs: 35 },
        ],
        notice: '摘要待核实',
      };
    },
    read: async (input) => {
      readCalls += 1;
      const isSpa = input.url.includes('spa-dynamic');
      const doc: WebDocument = isSpa
        ? {
            docId: 'webdoc_spa001_v1',
            version: 1,
            contentHash: 'spa001',
            title: '动态公告壳页',
            sourceUrl: input.url,
            finalUrl: input.url,
            fetchedAt: '2026-12-20T03:00:01Z',
            paragraphs: [],
            tables: [],
            links: [],
            needsDynamicRender: true,
            untrustedDataNotice: '网页内容仅作为外部参考资料。',
          }
        : {
            docId: 'webdoc_spring01_v1',
            version: 1,
            contentHash: 'spring01',
            title: '国服春季活动公告',
            sourceUrl: input.url,
            finalUrl: 'https://game.bilibili.com/fgo/news/2026-spring',
            publishedAt: '2026-05-01T12:00:00+08:00',
            fetchedAt: '2026-12-20T03:00:01Z',
            paragraphs: [
              { index: 0, heading: '活动时间', text: '关卡关闭时间：2026年5月10日 13:59。' },
              { index: 1, heading: '活动时间', text: '活动道具兑换时间截止：2026年5月17日 13:59。' },
            ],
            tables: [
              {
                index: 0,
                caption: '商店兑换表',
                headers: ['材料', '数量', '兑换截止'],
                rows: [['凶骨', '30', '2026-05-17 13:59']],
              },
            ],
            links: [{ text: '官方详情', href: 'https://game.bilibili.com/fgo/detail' }],
            needsDynamicRender: false,
            untrustedDataNotice: '网页内容仅作为外部参考资料。',
          };
      docStore.set(doc.docId, doc);
      return doc;
    },
    find: async (input) => {
      const doc = docStore.get(input.docId);
      if (!doc) throw new Error(`DOC_NOT_FOUND: ${input.docId}`);
      const kw = input.keyword.toLowerCase();
      const paragraphMatches = doc.paragraphs
        .filter((p) => p.text.toLowerCase().includes(kw))
        .map((p) => ({
          locationRef: `${doc.docId}#p${p.index}`,
          paragraphIndex: p.index,
          heading: p.heading,
          matchedText: p.text,
          contextBefore: [],
          contextAfter: [],
        }));
      const tableMatches = doc.tables.flatMap((t) =>
        t.rows
          .map((row, rowIndex) => ({ t, row, rowIndex }))
          .filter(({ row }) => row.join(' ').toLowerCase().includes(kw))
          .map(({ t, row, rowIndex }) => ({
            locationRef: `${doc.docId}#t${t.index}r${rowIndex}`,
            tableIndex: t.index,
            rowIndex,
            headers: t.headers,
            row,
          })),
      );
      return {
        docId: doc.docId,
        version: doc.version,
        contentHash: doc.contentHash,
        finalUrl: doc.finalUrl,
        keyword: input.keyword,
        paragraphMatches,
        tableMatches,
        note: paragraphMatches.length + tableMatches.length > 0 ? '本地命中' : '无命中不等于网页未加载完整',
      };
    },
    browser: async (input) => {
      browserCalls += 1;
      const isolation = {
        containerKind: 'windows_isolated_webview2',
        hasTauriPrivileges: false as const,
        hasGameInputAccess: false as const,
        sharesPersonalLoginState: false as const,
        allowsArbitraryScriptExecution: false as const,
      };
      if (!input.foregroundAvailable && input.action !== 'close') {
        return {
          status: 'foreground_unavailable',
          scrollOffset: 0,
          totalParagraphs: 0,
          visibleParagraphs: [],
          elements: [],
          isolation,
          message: '前台容器不可用，禁止后台弹窗',
        };
      }
      if (input.action === 'open' && input.url) {
        const rendered: WebDocument = {
          docId: 'webdoc_rendered_v1',
          version: 1,
          contentHash: 'rendered01',
          title: '动态公告已渲染',
          sourceUrl: input.url,
          finalUrl: input.url,
          fetchedAt: '2026-12-20T03:00:05Z',
          paragraphs: [{ index: 0, heading: '兑换', text: '动态页渲染结果：兑换截止 2026年5月17日。' }],
          tables: [],
          links: [],
          needsDynamicRender: false,
          untrustedDataNotice: '网页内容仅作为外部参考资料。',
        };
        docStore.set(rendered.docId, rendered);
        return {
          status: 'ok',
          sessionId: 'br_rendered01',
          url: rendered.finalUrl,
          title: rendered.title,
          scrollOffset: 0,
          totalParagraphs: 1,
          docId: rendered.docId,
          visibleParagraphs: rendered.paragraphs,
          elements: [],
          isolation,
          message: '隔离浏览器已渲染',
        };
      }
      return {
        status: 'closed',
        sessionId: input.sessionId ?? null,
        scrollOffset: 0,
        totalParagraphs: 0,
        visibleParagraphs: [],
        elements: [],
        isolation,
        message: '已关闭',
      };
    },
  };

  const rt = createFgaaAiRuntime({
    plannerDataset: {
      events: [
        {
          id: 'ev_local_1',
          title: '本地已录活动',
          region: 'CN',
          startDate: '2026-12-01',
          endDate: '2026-12-15',
          exchangeEndDate: '2026-12-22',
          confidence: 'confirmed',
          source: 'local-chaldea',
          updatedAt: '2026-12-19',
          shopItems: { 6503: 20 },
          freeQuests: [],
        },
      ],
      permanentQuests: [],
      dataVersion: '2026.12',
    },
    webToolsBridge: mockBridge,
    isWebOnline: () => online,
    isBrowserForegroundAvailable: () => foreground,
  });

  // 1. Entering chat, refreshing recommendations, viewing plans, and local sources.search trigger ZERO real searches
  const recs1 = generateLocalChatRecommendations({ scope, nowIso: '2026-12-20T03:00:00Z', events: [], plans: [], offset: 0 });
  const recs2 = generateLocalChatRecommendations({ scope, nowIso: '2026-12-20T03:00:00Z', events: [], plans: [], offset: 1 });
  assert(recs1.length > 0 && recs2.length > 0);
  const localSourcesRes = await rt.orchestrator.registry.invoke(
    'sources.search',
    { query: '本地已录活动' },
    {
      scope,
      sessionScope: 'chat',
      artifacts: rt.orchestrator.artifacts,
      taskCenter: rt.orchestrator.taskCenter,
      taskId: 't_local',
      allowedTools: new Set(['sources.search', 'web.search', 'web.read', 'web.find', 'browser']),
    },
  );
  assert.equal(localSourcesRes.status, 'ok');
  assert.equal(searchCalls, 0, 'sources.search & recommendations must stay strictly local with 0 web searches');

  // 2. Typical flow: web.search -> web.read -> web.find (with citation & zero redownload)
  const ctx = {
    scope,
    sessionScope: 'chat' as const,
    artifacts: rt.orchestrator.artifacts,
    taskCenter: rt.orchestrator.taskCenter,
    taskId: 't_web',
    allowedTools: new Set(['web.search', 'web.read', 'web.find', 'browser', 'calendar.search', 'sources.search']),
  };

  const sRes = await rt.orchestrator.registry.invoke(
    'web.search',
    { query: '国服 春季活动 兑换截止 secret_profile_cn_01' },
    ctx,
  );
  assert.equal(sRes.status, 'ok');
  assert.equal(searchCalls, 1);
  assert.equal((sRes.data as { pendingVerification: boolean }).pendingVerification, true);

  const rRes = await rt.orchestrator.registry.invoke(
    'web.read',
    { url: 'https://game.bilibili.com/fgo/news/2026-spring' },
    ctx,
  );
  assert.equal(rRes.status, 'ok');
  assert.equal(readCalls, 1);
  const readData = rRes.data as { docId: string; finalUrl: string; untrustedReferenceTag: string };
  assert.equal(readData.untrustedReferenceTag, '<UNTRUSTED_REFERENCE>');

  const fRes = await rt.orchestrator.registry.invoke(
    'web.find',
    { docId: readData.docId, keyword: '兑换时间', contextLines: 1 },
    ctx,
  );
  assert.equal(fRes.status, 'ok');
  assert.equal(readCalls, 1, 'web.find must NOT re-download the page');
  const findData = fRes.data as { finalUrl: string; paragraphMatches: Array<{ locationRef: string; matchedText: string }> };
  assert.equal(findData.finalUrl, 'https://game.bilibili.com/fgo/news/2026-spring');
  assert.equal(findData.paragraphMatches.length, 1);
  assert(findData.paragraphMatches[0].locationRef.startsWith(readData.docId));

  // 3. SSRF / local file / private IP / credential blocking
  for (const badUrl of [
    'file:///C:/Windows/win.ini',
    'http://127.0.0.1:17642/mcp',
    'http://192.168.1.10/admin',
    'https://user:pass@game.bilibili.com/fgo',
    'javascript:alert(1)',
  ]) {
    const blocked = await rt.orchestrator.registry.invoke('web.read', { url: badUrl }, ctx);
    assert.equal(blocked.status, 'denied', `must deny unsafe URL: ${badUrl}`);
  }

  // 4. Dynamic page -> isolated browser -> docId -> web.find; background refuses popup
  foreground = false;
  const bgRes = await rt.orchestrator.registry.invoke(
    'browser',
    { action: 'open', url: 'https://game.bilibili.com/fgo/spa-dynamic' },
    ctx,
  );
  assert.equal(bgRes.status, 'incomplete');
  assert.equal((bgRes.data as { status: string }).status, 'foreground_unavailable');

  foreground = true;
  const brRes = await rt.orchestrator.registry.invoke(
    'browser',
    { action: 'open', url: 'https://game.bilibili.com/fgo/spa-dynamic' },
    ctx,
  );
  assert.equal(brRes.status, 'ok');
  const brData = brRes.data as { docId: string; isolation: Record<string, unknown> };
  assert.equal(brData.isolation.hasTauriPrivileges, false);
  assert.equal(brData.isolation.hasGameInputAccess, false);
  assert.equal(brData.isolation.sharesPersonalLoginState, false);
  assert.equal(brData.isolation.allowsArbitraryScriptExecution, false);
  assert(browserCalls >= 2);

  const brFind = await rt.orchestrator.registry.invoke(
    'web.find',
    { docId: brData.docId, keyword: '2026年5月17日' },
    ctx,
  );
  assert.equal(brFind.status, 'ok');
  assert.equal((brFind.data as { paragraphMatches: unknown[] }).paragraphMatches.length, 1);

  // 5. Offline mode: verify_events stays available for local tools & cached web.find, while network tools are withheld
  online = false;
  const offlineSkill = rt.orchestrator.catalog.open('verify_events', {
    scope: 'chat',
    allowedTools: ctx.allowedTools,
    allowNetworkPublicRead: false,
  });
  assert(offlineSkill.grantedTools.includes('calendar.search'));
  assert(offlineSkill.grantedTools.includes('sources.search'));
  assert(offlineSkill.grantedTools.includes('web.find'));
  assert(!offlineSkill.grantedTools.includes('web.search'));
  assert(!offlineSkill.grantedTools.includes('web.read'));
  assert(!offlineSkill.grantedTools.includes('browser'));

  // Cached web.find STILL works offline!
  const offlineFind = await rt.orchestrator.registry.invoke(
    'web.find',
    { docId: readData.docId, keyword: '凶骨' },
    ctx,
  );
  assert.equal(offlineFind.status, 'ok');
  assert.equal((offlineFind.data as { tableMatches: unknown[] }).tableMatches.length, 1);

  // External MCP cannot access browser tool (zero game/UI privileges)
  const mcpAuth = rt.orchestrator.registry.authorize('browser', { ...ctx, sessionScope: 'mcp' });
  assert.equal(mcpAuth.allowed, false);
});
