import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  DEFAULT_BATTLE_DATASET,
  normalizeCatalogQuery,
  setDefaultCommunityTeamsProvider,
} from '../../src/fgaa/ai/battleGenerationAndTuning';
import type { ChaldeaDataProvider } from '../../src/fgaa/ai/chaldeaDataAdapter';
import { createFgaaAiRuntime } from '../../src/fgaa/ai/createFgaaAiRuntime';
import { BUNDLED_SKILLS_CATALOG } from '../../src/fgaa/ai/generatedSkillsCatalog';
import { createOpenAiHttpTransport } from '../../src/fgaa/ai/hostProxyStream';
import { generateLocalChatRecommendations } from '../../src/fgaa/ai/longTermPlanner';
import { normalizeProgressStagesForDisplay } from '../../src/fgaa/ai/SkillProgressCard';
import type { AiHostConfig, AiProviderConfig, ProfileScope, SkillProgressCardModel } from '../../src/fgaa/ai/types';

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

test('P0 maxToolRounds exhaustion triggers ONE final no-tools synthesis call and finalizes SkillProgressCard stages in chronological order', async () => {
  const scope: ProfileScope = { profileId: 'acc_max_rounds', region: 'CN' };
  const rt = createFgaaAiRuntime();

  const server = await startMockServer((body, idx) => {
    if (idx === 0) {
      return {
        content: '',
        tool_calls: [{ id: 'tc_1', name: 'skills__find', args: { goal: '验证打法' } }],
      };
    }
    if (idx === 1) {
      return {
        content: '',
        tool_calls: [{ id: 'tc_2', name: 'skills__open', args: { skillId: 'verify_battle' } }],
      };
    }
    if (idx === 2) {
      // Attempts a 3rd tool call when maxToolRounds === 2 -> blocked & terminated
      return {
        content: '',
        tool_calls: [{ id: 'tc_3', name: 'skills__open', args: { skillId: 'extract_guide' } }],
      };
    }
    // Call 3: final synthesis call MUST have NO tools defined!
    assert.equal(body.tools, undefined, 'final synthesis request must omit tools');
    return {
      content: '已汇总：已检索并打开 verify_battle 技能；因达到工具轮次上限，下一步请提供具体关卡与编队草稿。',
    };
  });

  try {
    const provider: AiProviderConfig = {
      id: 'p_synth',
      name: 'SynthMock',
      baseUrl: server.url,
      model: 'synth-m',
      models: ['synth-m'],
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
      plannerModel: { providerId: 'p_synth', model: 'synth-m' },
      executorModel: null,
      maxToolRounds: 2,
      maxSimulationsPerRequest: 50,
      autoCompactionEnabled: true,
      defaultContextWindowTokens: 16384,
      enableExternalMcp: false,
    };

    const res = await rt.orchestrator.run({
      prompt: '帮我查一下 verify_battle 并继续执行',
      scope,
      config,
      grantedTools: rt.orchestrator.registry.deriveDefaultGrantedTools('chat'),
      transportForProvider: () => createOpenAiHttpTransport({ baseUrl: server.url }),
    });

    assert.equal(server.captured.length, 4, 'must execute exactly 1 extra no-tools synthesis call');
    assert.equal(res.status, 'completed');
    assert(res.finalText.includes('已汇总'), 'finalText must contain synthesized summary instead of empty text');
    assert(res.blockedTools.some((b) => b.reason.includes('TOOL_ROUND_LIMIT_REACHED')));

    // Verify SkillProgressCard stage ordering & zero stuck running spinners!
    const stages = res.progressCard.stages;
    assert(stages.length >= 3, 'must preserve plan, discover, skill, and complete stages');
    assert.notEqual(stages[0].stepId, 'complete', 'completion stage must NEVER appear first');
    assert.notEqual(stages[0].title, '完成', 'first stage must NOT be renamed to 完成');
    assert.equal(stages[stages.length - 1].stepId, 'complete', 'completion stage must be LAST');
    for (const stage of stages) {
      assert.notEqual(stage.status, 'running', `stage ${stage.stepId} must not remain stuck in running`);
    }
  } finally {
    await server.close();
  }
});

test('P1 SkillProgressCard display normalizer reorders legacy out-of-order completion stage and clears stuck spinners on terminal cards', () => {
  const legacyCard: SkillProgressCardModel = {
    taskId: 'run_legacy',
    title: '美杜莎〔Saber〕查询',
    status: 'completed',
    activeStepId: 'skill_verify_events',
    expanded: true,
    updatedAt: '2026-12-22T00:00:00Z',
    stages: [
      {
        stepId: 'plan',
        skillId: 'general',
        title: '完成',
        status: 'completed',
        summary: '已完成',
        artifactRefs: [],
        updatedAt: '2026-12-22T00:00:05Z',
      },
      {
        stepId: 'discover',
        skillId: 'general',
        title: '发现技能',
        status: 'completed',
        summary: '找到 2 项',
        artifactRefs: [],
        updatedAt: '2026-12-22T00:00:01Z',
      },
      {
        stepId: 'skill_extract_guide',
        skillId: 'extract_guide',
        title: '提取攻略与消歧义',
        status: 'running',
        summary: '已加载',
        artifactRefs: [],
        updatedAt: '2026-12-22T00:00:02Z',
      },
    ],
  };

  const normalized = normalizeProgressStagesForDisplay(legacyCard);
  assert.equal(normalized[0].stepId, 'discover');
  assert.equal(normalized[1].stepId, 'skill_extract_guide');
  assert.equal(normalized[1].status, 'completed', 'stuck running stage must be finalized to card terminal status');
  assert.equal(normalized[2].title, '完成', 'completion stage must render LAST');
});

test('P0 cold production wiring: AccountSnapshot & QuestRef auto-production, optional snapshotRef fallback, verify_battle traceDiff, live plannerDatasetProvider, Chaldea guide.extract / teams.substitute / teams.search, and bracket normalization', async () => {
  const scope: ProfileScope = { profileId: 'acc_cold_prod', region: 'CN' };
  const otherScope: ProfileScope = { profileId: 'acc_other', region: 'CN' };

  // Mock real Chaldea catalog provider with Morgan, Koyanskaya, Medusa(Saber), and a quest
  const mockChaldea: ChaldeaDataProvider = {
    isWindowBound: () => true,
    queryCatalog: async (q) => {
      if (q.kind === 'quest') {
        return {
          kind: 'quest',
          region: q.region,
          dataVersion: 202612,
          total: 1,
          offset: 0,
          nextOffset: null,
          facets: {},
          missingIds: [],
          entries: [
            {
              id: 9409901,
              name: '冬木 90++ 副本',
              originalName: '冬木 90++',
              translated: true,
              aliases: ['冬木90++'],
              icon: null,
              phases: [1, 2, 3],
              phasesWithEnemies: [3],
            },
          ],
        };
      }
      const allServants = [
        {
          id: 704000,
          name: '摩根',
          originalName: 'モルガン',
          translated: true,
          aliases: ['水妃', 'morgan'],
          icon: null,
          rarity: 5,
          cost: 16,
          classId: 7,
          skillChoices: [
            { id: 1, slot: 1, name: '渴望的魅力', strengthStatus: 0, detail: '己方全体攻击力提升20%，自身NP增加30%' },
            { id: 2, slot: 2, name: '湖之加护', strengthStatus: 0, detail: '己方单体NP增加20%' },
          ],
        },
        {
          id: 604200,
          name: '光之高扬斯卡娅',
          originalName: '光のコヤンスカヤ',
          translated: true,
          aliases: ['杀狐', '光狐'],
          icon: null,
          rarity: 5,
          cost: 16,
          classId: 6,
          skillChoices: [
            { id: 3, slot: 1, name: '杀戮技巧', strengthStatus: 0, detail: '己方单体NP增加50%，技能冷却减少2回合' },
            { id: 4, slot: 3, name: 'NFF特别服务', strengthStatus: 0, detail: '己方单体Buster红卡性能提升50%' },
          ],
        },
        {
          id: 105600,
          name: '美杜莎(Saber)',
          originalName: 'メドゥーサ(セイバー)',
          translated: true,
          aliases: ['剑美杜莎'],
          icon: null,
          rarity: 5,
          cost: 16,
          classId: 1,
          skillChoices: [
            { id: 5, slot: 1, name: '魔眼', strengthStatus: 0, detail: '自身Quick绿卡性能提升30%，NP增加50%' },
          ],
        },
      ];
      const entries = allServants.filter((s) => {
        if (q.ids && q.ids.length > 0) return q.ids.includes(s.id);
        const search = (q.search ?? '').toLowerCase();
        if (!search) return true;
        return (
          s.name.toLowerCase().includes(search) ||
          s.aliases.some((a) => a.toLowerCase().includes(search))
        );
      });
      return {
        kind: q.kind,
        region: q.region,
        dataVersion: 202612,
        total: entries.length,
        offset: 0,
        nextOffset: null,
        facets: {},
        missingIds: [],
        entries: q.kind === 'servant' ? entries : [],
      };
    },
    queryQuestPreview: async ({ questId, phase, region }) => ({
      questId,
      phase,
      region,
      questName: '冬木 90++ 副本',
      enemyHash: null,
      battleBgUrl: null,
      stages: [
        {
          wave: 1,
          enemies: [
            {
              deckId: 1,
              npcId: 1,
              svtId: 100100,
              name: '最终首领',
              icon: null,
              classId: 1,
              classIcon: null,
              lv: 90,
              hp: 90000,
              chargeTurn: 3,
              hpBars: 1,
              isRare: false,
            },
          ],
        },
      ],
    }),
  };

  // Verify 山南敬助 ID fix in DEFAULT_BATTLE_DATASET
  const yamanami = DEFAULT_BATTLE_DATASET.catalog.find((e) => e.name === '山南敬助');
  assert.equal(yamanami?.id, 105500, '山南敬助 servant ID must be 105500');

  // Verify battle.traceDiff is bundled inside verify_battle skill
  const verifySkill = BUNDLED_SKILLS_CATALOG.find((s) => s.id === 'verify_battle');
  assert(verifySkill?.tools.includes('battle.traceDiff'), 'verify_battle must expose battle.traceDiff');

  let chaldeaPublicSearchCalled = false;
  setDefaultCommunityTeamsProvider({
    searchLocalCollections: () => [],
    searchChaldeaPublic: async ({ questId }) => {
      chaldeaPublicSearchCalled = true;
      return [
        {
          teamId: 'chaldea_public:777',
          author: 'ChaldeaUser',
          source: 'chaldea_public',
          region: 'CN',
          questId,
          phase: 3,
          title: '摩根单核 3T',
          notes: '公开队伍',
          likes: 42,
          bonusCeCount: 5,
          draft: {
            draftId: 'd_morgan',
            name: '摩根单核',
            slots: [{ position: 1, role: 'own', servantId: 704000, name: '摩根' }],
            wavesPlan: [{ wave: 1, attackerPosition: 1, baseNpDamageAtNp1: 110000, npGainPercent: 100, skillClicks: 3 }],
          },
        },
      ];
    },
  });

  try {
    const rt = createFgaaAiRuntime({
      chaldeaProvider: mockChaldea,
      allowTestDatasetFallback: false,
      plannerDatasetProvider: async (region) => ({
        dataVersion: 'chaldea-live-202612',
        events: [
          {
            eventId: 'ev_live_1',
            region,
            name: '实时本地活动',
            startAt: '2026-12-20T00:00:00Z',
            endAt: '2027-01-15T00:00:00Z',
            confidence: 'confirmed_region',
            sourceRef: 'chaldea_local',
            dataVersion: 'chaldea-live-202612',
            checkedAt: '2026-12-21T00:00:00Z',
            shopItems: [{ itemId: '6505', name: '凶骨', quantity: 20 }],
            farmingQuests: [
              {
                questId: 9409901,
                phase: 3,
                name: '冬木 90++ 副本',
                apCost: 40,
                sampleCount: 1500,
                dropsPerRun: { '6505': 0.9 },
                repeatable: true,
                routeSupported: true,
              },
            ],
          },
        ],
        permanentQuests: [
          {
            questId: 93000001,
            phase: 3,
            name: '冬木 X-C',
            apCost: 4,
            sampleCount: 5000,
            dropsPerRun: { '6505': 0.2 },
            repeatable: true,
            routeSupported: true,
          },
        ],
        servantGrowthTables: {
          704000: {
            servantId: 704000,
            name: '摩根',
            rarity: 5,
            ascensionStages: [
              { items: { '6505': { name: '凶骨', count: 5 } } },
              { items: { '6505': { name: '凶骨', count: 10 } } },
              { items: { '6505': { name: '凶骨', count: 15 } } },
              { items: { '6505': { name: '凶骨', count: 20 } } },
            ],
            skillStages: Array.from({ length: 9 }, () => ({ items: { '6505': { name: '凶骨', count: 4 } } })),
          },
        },
      }),
    });

    assert.equal(rt.discoveryIntegrity.ok, true, `discoveryIntegrity must be clean: ${JSON.stringify(rt.discoveryIntegrity)}`);

    // Seed owned servants in AccountSnapshotStore (zero pre-seeded artifacts in ArtifactStore!)
    rt.snapshotStore.mergePartialScan(scope, {
      scanBatchId: 'cold_1',
      observedAt: '2026-12-21T00:00:00Z',
      source: 'maa_scan',
      servants: [
        {
          instanceId: 'morgan_1',
          servantId: 704000,
          name: '摩根',
          level: 90,
          npLevel: 2,
          skills: [10, 10, 10],
          appendSkills: [0, 10, 0, 0, 0],
          meta: { source: 'maa_scan', observedAt: '2026-12-21T00:00:00Z', confidence: 0.99 },
        },
        {
          instanceId: 'koyan_1',
          servantId: 604200,
          name: '光之高扬斯卡娅',
          level: 90,
          npLevel: 1,
          skills: [10, 10, 10],
          appendSkills: [0, 0, 0, 0, 0],
          meta: { source: 'maa_scan', observedAt: '2026-12-21T00:00:00Z', confidence: 0.99 },
        },
      ],
    });

    const ctx = {
      scope,
      sessionScope: 'chat' as const,
      artifacts: rt.orchestrator.artifacts,
      allowedTools: new Set(rt.orchestrator.registry.listNames()),
    };

    // 1. CJK bracket normalization in catalog.resolve ("美杜莎〔Saber〕" matches "美杜莎(Saber)")
    assert.equal(normalizeCatalogQuery('美杜莎〔Saber〕'), '美杜莎(Saber)');
    const medusaResolve = await rt.orchestrator.registry.invoke(
      'catalog.resolve',
      { query: '美杜莎〔Saber〕', kind: 'servant' },
      ctx,
    );
    assert.equal(medusaResolve.status, 'ok');
    assert.equal((medusaResolve.data as { entity: { id: number } }).entity.id, 105600);

    // 2. catalog.resolve(kind: 'quest') and quest.inspect both produce valid QuestRef artifacts
    const questResolve = await rt.orchestrator.registry.invoke(
      'catalog.resolve',
      { query: '冬木', kind: 'quest' },
      ctx,
    );
    assert.equal(questResolve.status, 'ok');
    assert(questResolve.artifactRef?.startsWith('art_questref_'), 'catalog.resolve(quest) must emit QuestRef artifact');

    const questInspect = await rt.orchestrator.registry.invoke('quest.inspect', { questId: 9409901 }, ctx);
    assert.equal(questInspect.status, 'ok');
    assert(questInspect.artifactRef?.startsWith('art_questref_'), 'quest.inspect must emit QuestRef artifact');
    const questRefId = questInspect.artifactRef!;

    // 3. account.coverage / roster.search / inventory.items / boards.inspect produce valid AccountSnapshot artifact
    const covRes = await rt.orchestrator.registry.invoke('account.coverage', {}, ctx);
    assert(covRes.artifactRef?.startsWith('art_accountsnapshot_'), 'account.coverage must emit AccountSnapshot artifact');

    // 4. Cold teams.search retrieves Chaldea public teams via searchChaldeaPublic
    const teamSearch = await rt.orchestrator.registry.invoke('teams.search', { questId: 9409901, phase: 3 }, ctx);
    assert.equal(teamSearch.status, 'ok');
    assert.equal(chaldeaPublicSearchCalled, true);
    assert((teamSearch.data as { teams: Array<{ teamId: string }> }).teams.some((t) => t.teamId === 'chaldea_public:777'));

    // 5. Cold battle.draft -> boards.compare / battle.validate / battle.simulate / battle.optimize / growth.breakpoint / teams.match ALL work WITHOUT explicit snapshotRef!
    const draftRes = await rt.orchestrator.registry.invoke(
      'battle.draft',
      {
        draft: {
          draftId: 'cold_d1',
          name: '冷启动摩根队',
          slots: [{ position: 1, role: 'own', servantId: 704000, name: '摩根' }],
          wavesPlan: [{ wave: 1, attackerPosition: 1, baseNpDamageAtNp1: 110000, npGainPercent: 100, skillClicks: 3 }],
        },
      },
      ctx,
    );
    const draftRefId = draftRes.artifactRef!;

    const cmpNoSnap = await rt.orchestrator.registry.invoke('boards.compare', { draftRef: draftRefId }, ctx);
    assert.equal(cmpNoSnap.status, 'ok');

    const valNoSnap = await rt.orchestrator.registry.invoke(
      'battle.validate',
      { questRef: questRefId, draftRef: draftRefId },
      ctx,
    );
    assert.equal(valNoSnap.status, 'ok');

    const simNoSnap = await rt.orchestrator.registry.invoke(
      'battle.simulate',
      { questRef: questRefId, draftRef: draftRefId },
      ctx,
    );
    assert.equal(simNoSnap.status, 'ok');

    const optNoSnap = await rt.orchestrator.registry.invoke(
      'battle.optimize',
      { questRef: questRefId, draftRef: draftRefId },
      ctx,
    );
    assert.equal(optNoSnap.status, 'ok');

    const bpNoSnap = await rt.orchestrator.registry.invoke(
      'growth.breakpoint',
      { questRef: questRefId, draftRef: draftRefId },
      ctx,
    );
    assert.equal(bpNoSnap.status, 'ok');

    const matchNoSnap = await rt.orchestrator.registry.invoke('teams.match', { questRef: questRefId }, ctx);
    assert.equal(matchNoSnap.status, 'ok');

    // Security check: explicit cross-profile snapshotRef MUST still be rejected!
    const otherSnap = rt.orchestrator.artifacts.put({
      type: 'AccountSnapshot',
      scope: otherScope,
      summary: 'other profile snapshot',
      source: 'test',
      data: {
        profileId: otherScope.profileId,
        region: otherScope.region,
        snapshotVersion: 1,
        servants: [],
        craftEssences: [],
        classBoardSquares: {},
        grandClassBoardSquares: {},
      },
    });
    const crossProfile = await rt.orchestrator.registry.invoke(
      'boards.compare',
      { draftRef: draftRefId, snapshotRef: otherSnap.refId },
      ctx,
    );
    assert.equal(crossProfile.status, 'failed');
    assert(crossProfile.failureReason?.includes('ARTIFACT_SCOPE_DENIED'));

    // 6. Real chaldeaProvider wired into guide.extract & teams.substitute (Morgan / Koyanskaya NOT in 11-entry fixture!)
    const extracted = await rt.orchestrator.registry.invoke(
      'guide.extract',
      { sourceType: 'text', detectedNames: ['摩根', '杀狐', '美杜莎〔Saber〕'] },
      ctx,
    );
    assert.equal(extracted.status, 'ok');
    const resolvedIds = (extracted.data as { resolved: Array<{ id: number }> }).resolved.map((e) => e.id);
    assert(resolvedIds.includes(704000) && resolvedIds.includes(604200) && resolvedIds.includes(105600));

    const subRes = await rt.orchestrator.registry.invoke(
      'teams.substitute',
      { missingServantId: 504500, requiredRoles: ['np_charger_50'], minNpCharge: 50 },
      ctx,
    );
    assert.equal(subRes.status, 'ok');
    assert(
      (subRes.data as { substitutes: Array<{ servantId: number }> }).substitutes.some((s) => s.servantId === 604200),
      'teams.substitute must discover owned Koyanskaya via real chaldeaProvider',
    );

    // 7. Dynamic plannerDatasetProvider feeds calendar.search, growth.cost (complete!), and farm.compare (never null estimatedAp)
    const calRes = await rt.orchestrator.registry.invoke('calendar.search', {}, ctx);
    assert.equal((calRes.data as { events: unknown[] }).events.length, 1);

    const growthRes = await rt.orchestrator.registry.invoke(
      'growth.cost',
      { servantName: '摩根', servantId: 704000, currentAscension: 0, targetAscension: 4, currentSkills: [1, 1, 1], targetSkills: [10, 10, 10] },
      ctx,
    );
    assert.equal(growthRes.status, 'ok', 'growth.cost with real servantGrowthTables must return complete ok status');
    assert.equal((growthRes.data as { missingMaterialTable: boolean }).missingMaterialTable, false);

    // Tolerate partial/alternative LLM demand keys without NaN/null estimatedAp
    const farmRes = await rt.orchestrator.registry.invoke(
      'farm.compare',
      { demands: [{ itemId: '6505', name: '凶骨', required: 20 }] },
      ctx,
    );
    assert.equal(farmRes.status, 'ok');
    const opts = (farmRes.data as { options: Array<{ estimatedAp: number }> }).options;
    assert(opts.length >= 2);
    for (const o of opts) {
      assert(Number.isFinite(o.estimatedAp) && o.estimatedAp > 0, `estimatedAp must be positive finite number, got ${o.estimatedAp}`);
    }

    // 8. plans.draft + plans.recalculate + generateLocalChatRecommendations tolerate omitted step.demands without crashing
    const draftPlan = await rt.orchestrator.registry.invoke(
      'plans.draft',
      {
        title: '缺省 demands 容错计划',
        goals: ['刷凶骨'],
        steps: [
          {
            stepId: 's1',
            group: 'do_now',
            title: '常驻周回',
            confidence: 'confirmed_region',
            suggestedRuns: 5,
          },
        ],
      },
      ctx,
    );
    assert.equal(draftPlan.status, 'ok');
    const planId = (draftPlan.data as { planId: string }).planId;
    const recalc = await rt.orchestrator.registry.invoke('plans.recalculate', { planId }, ctx);
    assert.equal(recalc.status, 'ok');
    rt.planStore.confirmPlan(planId, scope);
    const recs = generateLocalChatRecommendations({
      scope,
      nowIso: '2026-12-21T00:00:00Z',
      events: [],
      plans: rt.planStore.list(scope),
    });
    assert(recs.length > 0);
  } finally {
    setDefaultCommunityTeamsProvider(null);
  }
});

test('P1 hardened JSON schemas expose inner properties for LLM tool-calling reliability and web tool docs', () => {
  const rt = createFgaaAiRuntime();
  const getParams = (name: string) => rt.orchestrator.registry.get(name)?.parameters as Record<string, any>;

  // farm.optimize & farm.compare
  for (const name of ['farm.optimize', 'farm.compare']) {
    const itemProps = getParams(name)?.properties?.demands?.items?.properties;
    assert(itemProps?.itemId && itemProps?.name && itemProps?.deficit, `${name} must declare demands inner properties`);
  }

  // battle.draft & battle.patch
  assert(getParams('battle.draft')?.properties?.draft?.properties?.wavesPlan, 'battle.draft must declare inner draft properties');
  assert(getParams('battle.patch')?.properties?.waveUpdates?.items?.properties?.wave, 'battle.patch must declare waveUpdates inner properties');
  assert(getParams('battle.patch')?.properties?.slotUpdates?.items?.properties?.position, 'battle.patch must declare slotUpdates inner properties');

  // plans.draft, growth.cost, battle.traceDiff, events.exchange
  assert(getParams('plans.draft')?.properties?.steps?.items?.properties?.demands?.items?.properties?.itemId, 'plans.draft must declare steps[].demands schema');
  assert(getParams('growth.cost')?.properties?.targets?.items?.properties?.required, 'growth.cost must declare targets schema');
  assert(getParams('battle.traceDiff')?.properties?.simulated?.items?.properties?.action, 'battle.traceDiff must declare simulated trace schema');
  assert(getParams('events.exchange')?.properties?.deficits?.additionalProperties?.type === 'number', 'events.exchange must declare deficits value schema');

  // web.read & web.search documentation
  const webRead = rt.orchestrator.registry.get('web.read')!;
  assert(webRead.description.includes('2097152'), 'web.read description must document 2 MiB default maxBytes');
  const webSearch = rt.orchestrator.registry.get('web.search')!;
  assert(webSearch.description.includes('Baidu -> Bing'), 'web.search description must document Baidu-first auto order');
  const marketDesc = String((webSearch.parameters as any)?.properties?.market?.description ?? '');
  assert(marketDesc.includes('CN-zh') && marketDesc.includes('JP-ja') && marketDesc.includes('US-en'));
});
