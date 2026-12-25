import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { CatalogEntry } from '../../src/fgaa/chaldeaCatalog';
import { FGO_ASSISTANT_STYLE_AND_DOMAIN_PROMPT } from '../../src/fgaa/ai/agentOrchestrator';
import {
  resolveServantCnNickname,
  type ChaldeaDataProvider,
} from '../../src/fgaa/ai/chaldeaDataAdapter';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime';
import { BUNDLED_SKILLS_CATALOG } from '../../src/fgaa/ai/generatedSkillsCatalog';
import { createOpenAiHttpTransport } from '../../src/fgaa/ai/hostProxyStream';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiHostConfig,
  type AiProviderConfig,
  type ProfileScope,
} from '../../src/fgaa/ai/types';

function makeServantEntry(
  id: number,
  name: string,
  originalName: string,
  classId: number,
  rarity: number,
  aliases: string[] = [],
): CatalogEntry {
  return {
    id,
    name,
    originalName,
    translated: true,
    aliases,
    icon: null,
    rarity,
    cost: rarity >= 5 ? 16 : 12,
    classId,
  };
}

const FIXTURE_SERVANTS: readonly CatalogEntry[] = [
  makeServantEntry(205400, '幼体／提亚马特', 'ラーヴァ／ティアマト', 2, 5, [
    '幼体／提亚马特',
    '弓提亚马特',
    '弓提妈',
    '水提妈',
    '泳装提妈',
  ]),
  makeServantEntry(1001600, '幼体／提亚马特', 'ラーヴァ／ティアマト', 10, 5, [
    '幼体／提亚马特',
    '小提妈',
    '幼提妈',
    '提妈',
  ]),
  makeServantEntry(9935400, '提亚马特', 'ティアマト', 20, 5, ['提亚马特', '提妈']),
  makeServantEntry(2301000, '特诺奇蒂特兰', 'テノチティトラン', 23, 4, [
    '特诺奇蒂特兰',
    '泳装特拉洛克',
    '特拉洛克',
    '雨神',
  ]),
  makeServantEntry(2800500, '特诺奇蒂特兰', 'テノチティトラン', 28, 4, [
    '特诺奇蒂特兰',
    '特拉洛克',
    '雨神',
  ]),
  makeServantEntry(4000100, 'Ｕ－奥尔加玛丽', 'Ｕ－オルガマリー', 40, 5, [
    'Ｕ－奥尔加玛丽',
    '所长',
  ]),
  makeServantEntry(9945590, 'Ｅ－火玛丽', 'Ｅ－フレアマリー', 99, 0, ['火所长', '火玛丽']),
  makeServantEntry(2300900, '谜之代行者C.I.E.L', '謎の代行者C.I.E.L', 23, 5, [
    '谜之代行者C.I.E.L',
    '咖喱学姐',
    '学姐',
    '星之希耶尔',
  ]),
  makeServantEntry(603500, '虞美人', '虞美人', 6, 4, ['虞美人', '学姐', '老芥']),
  makeServantEntry(704700, '阿尔托莉雅·卡斯特', 'アルトリア・キャスター', 7, 5, [
    '阿尔托莉雅·卡斯特',
    '呆B',
    '水C呆',
    '汇呆',
  ]),
  makeServantEntry(504500, '阿尔托莉雅·卡斯特', 'アルトリア・キャスター', 5, 5, [
    '阿尔托莉雅·卡斯特',
    'C呆',
    '术呆',
  ]),
  makeServantEntry(604200, '光之高扬斯卡娅', '光のコヤンスカヤ', 6, 5, [
    '光之高扬斯卡娅',
    '杀狐',
    '光狐',
  ]),
  makeServantEntry(704300, '伊吹童子', '伊吹童子', 7, 5, ['伊吹童子', '水伊吹', '泳装伊吹']),
  makeServantEntry(2300600, 'ＢＢ迪拜', 'ＢＢドバイ', 23, 5, ['ＢＢ迪拜', 'BB迪拜', '黄金BB']),
  makeServantEntry(2300200, 'BB', 'ＢＢ', 23, 5, ['BB', '水B', '科B']),
  makeServantEntry(2800900, 'Phantasmoon', 'ファンタズムーン', 28, 5, [
    'Phantasmoon',
    '幻月',
    '月披',
    '白月姬',
  ]),
  makeServantEntry(2800100, '奥伯龙', 'オベロン', 28, 5, ['奥伯龙', '奥宝']),
  makeServantEntry(704000, '摩根', 'モルガン', 7, 5, ['摩根', '王姐']),
  makeServantEntry(505300, '雨之魔女梣', '雨の魔女トネリコ', 5, 5, [
    '雨之魔女梣',
    '术摩根',
    '水摩根',
  ]),
];

function createFixtureChaldeaProvider(): ChaldeaDataProvider {
  return {
    isWindowBound: () => true,
    getDataFreshness: () => ({ downloaded: true, stale: false }),
    queryCatalog: async (query) => {
      let rows = [...FIXTURE_SERVANTS];
      if (query.ids && query.ids.length > 0) {
        const idSet = new Set(query.ids);
        rows = rows.filter((r) => idSet.has(r.id));
      } else if (query.search) {
        const needle = query.search.trim().toLowerCase();
        rows = rows.filter(
          (r) =>
            r.name.toLowerCase().includes(needle) ||
            r.originalName.toLowerCase().includes(needle) ||
            r.aliases.some((a) => a.toLowerCase().includes(needle)),
        );
      }
      const limit = query.limit ?? 20;
      const entries = rows.slice(0, limit);
      return {
        kind: query.kind,
        region: query.region,
        dataVersion: 20261223,
        entries,
        total: rows.length,
        offset: 0,
        nextOffset: null,
        facets: {},
        missingIds: [],
      };
    },
  };
}

async function startMockServer(
  handler: (
    body: {
      model: string;
      messages: Array<{ role: string; content: unknown; name?: string }>;
      tools?: Array<{ function: { name: string } }>;
    },
    callIdx: number,
  ) => { content: string; tool_calls?: Array<{ id: string; name: string; args: Record<string, unknown> }> },
) {
  const captured: Array<{
    model: string;
    messages: Array<{ role: string; content: unknown; name?: string }>;
    tools?: Array<{ function: { name: string } }>;
  }> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += String(c)));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      captured.push(body);
      const reply = handler(body, captured.length - 1);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              finish_reason: reply.tool_calls?.length ? 'tool_calls' : 'stop',
              message: {
                role: 'assistant',
                content: reply.content,
                ...(reply.tool_calls?.length
                  ? {
                      tool_calls: reply.tool_calls.map((tc) => ({
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                      })),
                    }
                  : {}),
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 35, total_tokens: 155 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('FGO CN servant nickname resolver maps 水提妈/水雨神 and key community aliases without confusion', () => {
  assert.equal(resolveServantCnNickname('水提妈')?.canonicalId, 205400);
  assert.equal(resolveServantCnNickname('水提妈')?.className, 'Archer');
  assert.equal(resolveServantCnNickname('泳装提亚马特')?.canonicalId, 205400);
  assert.equal(resolveServantCnNickname('弓提妈')?.canonicalId, 205400);

  assert.equal(resolveServantCnNickname('提妈')?.canonicalId, 1001600);
  assert.equal(resolveServantCnNickname('提妈')?.className, 'Alter Ego');

  assert.equal(resolveServantCnNickname('水雨神')?.canonicalId, 2301000);
  assert.equal(resolveServantCnNickname('水雨神')?.className, 'Moon Cancer');
  assert.equal(resolveServantCnNickname('泳装特拉洛克')?.canonicalId, 2301000);
  assert.equal(resolveServantCnNickname('泳装特诺奇蒂特兰')?.canonicalId, 2301000);

  assert.equal(resolveServantCnNickname('所长')?.canonicalId, 4000100);
  assert.equal(resolveServantCnNickname('U-奥尔加玛丽')?.canonicalId, 4000100);
  assert.equal(resolveServantCnNickname('希耶尔')?.canonicalId, 2300900);
  assert.equal(resolveServantCnNickname('学姐')?.canonicalId, 2300900);
  assert.equal(resolveServantCnNickname('汇呆')?.canonicalId, 704700);
  assert.equal(resolveServantCnNickname('泳装阿尔托莉雅·卡斯特')?.canonicalId, 704700);
  assert.equal(resolveServantCnNickname('C呆')?.canonicalId, 504500);
  assert.equal(resolveServantCnNickname('c呆')?.canonicalId, 504500);
  assert.equal(resolveServantCnNickname('杀狐')?.canonicalId, 604200);
  assert.equal(resolveServantCnNickname('水伊吹')?.canonicalId, 704300);
  assert.equal(resolveServantCnNickname('BB迪拜')?.canonicalId, 2300600);
  assert.equal(resolveServantCnNickname('水BB')?.canonicalId, 2300200);
  assert.equal(resolveServantCnNickname('月批')?.canonicalId, 2800900);
  assert.equal(resolveServantCnNickname('月批')?.className, 'Pretender');
  assert.equal(resolveServantCnNickname('奥宝')?.canonicalId, 2800100);
  assert.equal(resolveServantCnNickname('摩根')?.canonicalId, 704000);
  assert.equal(resolveServantCnNickname('梣')?.canonicalId, 505300);
  assert.equal(resolveServantCnNickname('救世主梣')?.canonicalId, 505300);
  assert.equal(resolveServantCnNickname('水摩根')?.canonicalId, 505300);

  // Ambiguous base names remain unresolved so Chaldea returns all forms for disambiguation
  assert.equal(resolveServantCnNickname('尼禄'), null);
  assert.equal(resolveServantCnNickname('BB'), null);
  assert.equal(resolveServantCnNickname('幼体／提亚马特'), null);
});

test('catalog.resolve("水提妈") resolves to Archer 幼体／提亚马特 (205400) and catalog.resolve("水雨神") resolves to Moon Cancer 特诺奇蒂特兰 (2301000)', async () => {
  const scope: ProfileScope = { profileId: 'acc_nick', region: 'CN' };
  const rt = createFgaaAiRuntime({ chaldeaProvider: createFixtureChaldeaProvider() });
  const ctx = {
    scope,
    sessionScope: 'chat' as const,
    artifacts: rt.orchestrator.artifacts,
    allowedTools: new Set(['catalog.resolve']),
  };

  const waterTiamat = await rt.orchestrator.registry.invoke(
    'catalog.resolve',
    { query: '水提妈', kind: 'servant' },
    ctx,
  );
  assert.equal(waterTiamat.status, 'ok');
  const wtData = waterTiamat.data as {
    ambiguous: boolean;
    entity: {
      id: number;
      resolvedNickname?: { canonicalId: number; className: string; disambiguationNote?: string };
      regions: { CN?: { name: string; classId?: number } };
    };
  };
  assert.equal(wtData.ambiguous, false);
  assert.equal(wtData.entity.id, 205400);
  assert.notEqual(wtData.entity.id, 2301000, '水提妈 must NEVER resolve to 泳装特拉洛克');
  assert.equal(wtData.entity.regions.CN?.name, '幼体／提亚马特');
  assert.equal(wtData.entity.regions.CN?.classId, 2);
  assert.equal(wtData.entity.resolvedNickname?.className, 'Archer');

  const waterTlaloc = await rt.orchestrator.registry.invoke(
    'catalog.resolve',
    { query: '水雨神', kind: 'servant' },
    ctx,
  );
  assert.equal(waterTlaloc.status, 'ok');
  const wrData = waterTlaloc.data as {
    ambiguous: boolean;
    entity: {
      id: number;
      resolvedNickname?: { canonicalId: number; className: string };
      regions: { CN?: { name: string; classId?: number } };
    };
  };
  assert.equal(wrData.ambiguous, false);
  assert.equal(wrData.entity.id, 2301000);
  assert.notEqual(wrData.entity.id, 205400, '水雨神 must NEVER resolve to 泳装提亚马特');
  assert.equal(wrData.entity.regions.CN?.name, '特诺奇蒂特兰');
  assert.equal(wrData.entity.regions.CN?.classId, 23);
  assert.equal(wrData.entity.resolvedNickname?.className, 'Moon Cancer');

  // Enemy boss entries for 所长 and 提妈 must not pollute playable resolution
  const olga = await rt.orchestrator.registry.invoke(
    'catalog.resolve',
    { query: '所长', kind: 'servant' },
    ctx,
  );
  assert.equal(olga.status, 'ok');
  assert.equal((olga.data as { entity: { id: number } }).entity.id, 4000100);

  const phantasmoon = await rt.orchestrator.registry.invoke(
    'catalog.resolve',
    { query: '月批', kind: 'servant' },
    ctx,
  );
  assert.equal(phantasmoon.status, 'ok');
  assert.equal((phantasmoon.data as { entity: { id: number } }).entity.id, 2800900);

  const summerBb = await rt.orchestrator.registry.invoke(
    'catalog.resolve',
    { query: '水BB', kind: 'servant' },
    ctx,
  );
  assert.equal(summerBb.status, 'ok');
  assert.equal((summerBb.data as { entity: { id: number } }).entity.id, 2300200);

  const aesc = await rt.orchestrator.registry.invoke(
    'catalog.resolve',
    { query: '救世主梣', kind: 'servant' },
    ctx,
  );
  assert.equal(aesc.status, 'ok');
  assert.equal((aesc.data as { entity: { id: number } }).entity.id, 505300);

  // Prompt explicitly warns against guessing nicknames without catalog verification
  assert(FGO_ASSISTANT_STYLE_AND_DOMAIN_PROMPT.includes('水提妈'));
  assert(FGO_ASSISTANT_STYLE_AND_DOMAIN_PROMPT.includes('水雨神'));
  assert(FGO_ASSISTANT_STYLE_AND_DOMAIN_PROMPT.includes('catalog.resolve'));
});

test('maxToolRounds counts LLM tool-calling turns rather than individual parallel calls in a single turn', async () => {
  const scope: ProfileScope = { profileId: 'acc_parallel_rounds', region: 'CN' };
  const rt = createFgaaAiRuntime({ chaldeaProvider: createFixtureChaldeaProvider() });

  const server = await startMockServer((_body, idx) => {
    if (idx === 0) {
      // Round 1: 4 parallel catalog.resolve calls in a single LLM turn
      return {
        content: '',
        tool_calls: [
          { id: 'tc_p1', name: 'catalog__resolve', args: { query: '水提妈', kind: 'servant' } },
          { id: 'tc_p2', name: 'catalog__resolve', args: { query: '水雨神', kind: 'servant' } },
          { id: 'tc_p3', name: 'catalog__resolve', args: { query: '汇呆', kind: 'servant' } },
          { id: 'tc_p4', name: 'catalog__resolve', args: { query: '所长', kind: 'servant' } },
        ],
      };
    }
    if (idx === 1) {
      // Round 2: 3 parallel catalog.resolve calls in a second LLM turn
      return {
        content: '',
        tool_calls: [
          { id: 'tc_p5', name: 'catalog__resolve', args: { query: 'C呆', kind: 'servant' } },
          { id: 'tc_p6', name: 'catalog__resolve', args: { query: '月批', kind: 'servant' } },
          { id: 'tc_p7', name: 'catalog__resolve', args: { query: '救世主梣', kind: 'servant' } },
        ],
      };
    }
    return {
      content: '已核实全部 7 位从者：水提妈为弓阶幼体／提亚马特(205400)，水雨神为月癌阶特诺奇蒂特兰(2301000)。',
    };
  });

  try {
    const provider: AiProviderConfig = {
      id: 'p_parallel',
      name: 'ParallelMock',
      baseUrl: server.url,
      model: 'parallel-m',
      models: ['parallel-m'],
      allowAccountSummary: false,
      supportsTools: true,
      supportsVision: false,
      hasApiKey: true,
      apiKeyHint: '****0000',
    };
    const config: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [provider],
      plannerModel: { providerId: 'p_parallel', model: 'parallel-m' },
      executorModel: null,
      maxToolRounds: 2,
      maxSimulationsPerRequest: 50,
      autoCompactionEnabled: false,
      defaultContextWindowTokens: 131072,
      enableExternalMcp: false,
    };

    const res = await rt.orchestrator.run({
      prompt: '帮我核对水提妈、水雨神、汇呆、所长、C呆、月批、救世主梣',
      scope,
      config,
      grantedTools: rt.orchestrator.registry.deriveDefaultGrantedTools('chat'),
      alwaysExposedTools: ['catalog.resolve'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.executedTools.length, 7, 'all 7 parallel calls across 2 turns must execute');
    assert.equal(res.blockedTools.length, 0, 'parallel calls within 2 turns must NOT trigger TOOL_ROUND_LIMIT_REACHED');
    assert(res.finalText.includes('205400'));
    assert(res.finalText.includes('2301000'));
  } finally {
    await server.close();
  }
});

test('maxToolRounds still blocks turn maxToolRounds+1 and enforces per-call safety cap', async () => {
  const scope: ProfileScope = { profileId: 'acc_round_cap', region: 'CN' };
  const rt = createFgaaAiRuntime({ chaldeaProvider: createFixtureChaldeaProvider() });

  const server = await startMockServer((body, idx) => {
    if (idx === 0) {
      return {
        content: '',
        tool_calls: [
          { id: 'tc_r1a', name: 'catalog__resolve', args: { query: '水提妈', kind: 'servant' } },
          { id: 'tc_r1b', name: 'catalog__resolve', args: { query: '水雨神', kind: 'servant' } },
        ],
      };
    }
    if (idx === 1) {
      return {
        content: '',
        tool_calls: [
          { id: 'tc_r2a', name: 'catalog__resolve', args: { query: '所长', kind: 'servant' } },
          { id: 'tc_r2b', name: 'catalog__resolve', args: { query: '汇呆', kind: 'servant' } },
        ],
      };
    }
    if (idx === 2) {
      // Turn 3 exceeds maxToolRounds=2 -> blocked and terminated
      return {
        content: '',
        tool_calls: [
          { id: 'tc_r3a', name: 'catalog__resolve', args: { query: '月批', kind: 'servant' } },
        ],
      };
    }
    assert.equal(body.tools, undefined, 'final synthesis call must omit tools');
    return { content: '达到轮次上限后的汇总回复。' };
  });

  try {
    const provider: AiProviderConfig = {
      id: 'p_cap',
      name: 'CapMock',
      baseUrl: server.url,
      model: 'cap-m',
      models: ['cap-m'],
      allowAccountSummary: false,
      supportsTools: true,
      supportsVision: false,
      hasApiKey: true,
      apiKeyHint: '****0000',
    };
    const config: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [provider],
      plannerModel: { providerId: 'p_cap', model: 'cap-m' },
      executorModel: null,
      maxToolRounds: 2,
      maxSimulationsPerRequest: 50,
      autoCompactionEnabled: false,
      defaultContextWindowTokens: 131072,
      enableExternalMcp: false,
    };

    const res = await rt.orchestrator.run({
      prompt: '连续查三轮',
      scope,
      config,
      grantedTools: rt.orchestrator.registry.deriveDefaultGrantedTools('chat'),
      alwaysExposedTools: ['catalog.resolve'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.executedTools.length, 4, 'first 2 turns (2 calls each) must complete');
    assert.equal(res.blockedTools.length, 1);
    assert(res.blockedTools[0].reason.includes('TOOL_ROUND_LIMIT_REACHED: max 2'));
    assert.equal(server.captured.length, 4, '3 turns + 1 final no-tools synthesis');
  } finally {
    await server.close();
  }

  // Verify single-turn spam safety cap: Math.max(maxToolRounds * 4, 36) = 36
  const spamServer = await startMockServer((_body, idx) => {
    if (idx === 0) {
      return {
        content: '',
        tool_calls: Array.from({ length: 38 }, (_, i) => ({
          id: `tc_spam_${i}`,
          name: 'catalog__resolve',
          args: { query: '水提妈', kind: 'servant' },
        })),
      };
    }
    return { content: '单轮调用超限后已收束回复。' };
  });

  try {
    const provider: AiProviderConfig = {
      id: 'p_spam',
      name: 'SpamMock',
      baseUrl: spamServer.url,
      model: 'spam-m',
      models: ['spam-m'],
      allowAccountSummary: false,
      supportsTools: true,
      supportsVision: false,
      hasApiKey: true,
      apiKeyHint: '****0000',
    };
    const config: AiHostConfig = {
      version: 1,
      enabled: true,
      providers: [provider],
      plannerModel: { providerId: 'p_spam', model: 'spam-m' },
      executorModel: null,
      maxToolRounds: 2,
      maxSimulationsPerRequest: 50,
      autoCompactionEnabled: false,
      defaultContextWindowTokens: 131072,
      enableExternalMcp: false,
    };

    const spamRes = await rt.orchestrator.run({
      prompt: '测试单轮安全上限',
      scope,
      config,
      grantedTools: rt.orchestrator.registry.deriveDefaultGrantedTools('chat'),
      alwaysExposedTools: ['catalog.resolve'],
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: spamServer.url }),
    });

    assert.equal(spamRes.status, 'completed');
    assert.equal(spamRes.executedTools.length, 36, 'per-call safety cap must stop at 36 calls');
    assert.equal(spamRes.blockedTools.length, 2, 'calls 37..38 must be blocked by per-call safety cap');
    assert(spamRes.blockedTools.every((b) => b.reason.includes('TOOL_ROUND_LIMIT_REACHED')));
  } finally {
    await spamServer.close();
  }
});

test('orchestrate_plan_and_tasks bundled skill guides direct schedule.upsert / plans.draft without wasting item-ID lookups', () => {
  const skill = BUNDLED_SKILLS_CATALOG.find((s) => s.id === 'orchestrate_plan_and_tasks');
  assert(skill, 'orchestrate_plan_and_tasks must exist in BUNDLED_SKILLS_CATALOG');
  assert(skill.instructions.includes('schedule.upsert'));
  assert(skill.instructions.includes('plans.draft'));
  assert(skill.instructions.includes('catalog.resolve'));
  assert(skill.instructions.includes('demands: []'));
});

test('DEFAULT_AI_HOST_CONFIG raises default maxToolRounds to 20', () => {
  assert.equal(DEFAULT_AI_HOST_CONFIG.maxToolRounds, 20);
});
