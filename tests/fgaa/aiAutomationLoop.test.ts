import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import type { LogSnippetEntry } from '../../src/components/LogsPanel';
import type { PostRunRecordSummary } from '../../src/fgaa/ai/PostRunRecalcBanner';
import type { LongTermPlanRecord } from '../../src/fgaa/ai/longTermPlanner';
import type { ProfileScope } from '../../src/fgaa/ai/types';
import type { RuntimeRun } from '../../src/fgaa/runtimeEvents';
import { coreUiZhCN } from '../../src/fgaa/locales/zh-CN/coreUi';
import { coreUiZhTW } from '../../src/fgaa/locales/zh-TW/coreUi';
import { coreUiEnUS } from '../../src/fgaa/locales/en-US/coreUi';
import { coreUiJaJP } from '../../src/fgaa/locales/ja-JP/coreUi';
import { coreUiKoKR } from '../../src/fgaa/locales/ko-KR/coreUi';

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
let battleStatsMod: typeof import('../../src/fgaa/BattleRunStatistics');
let logsPanelMod: typeof import('../../src/components/LogsPanel');
let postRunBannerMod: typeof import('../../src/fgaa/ai/PostRunRecalcBanner');

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  battleStatsMod = (await viteServer.ssrLoadModule(
    '/src/fgaa/BattleRunStatistics.tsx',
  )) as typeof import('../../src/fgaa/BattleRunStatistics');
  logsPanelMod = (await viteServer.ssrLoadModule(
    '/src/components/LogsPanel.tsx',
  )) as typeof import('../../src/components/LogsPanel');
  postRunBannerMod = (await viteServer.ssrLoadModule(
    '/src/fgaa/ai/PostRunRecalcBanner.tsx',
  )) as typeof import('../../src/fgaa/ai/PostRunRecalcBanner');
});

after(async () => {
  if (viteServer) {
    await viteServer.close();
  }
});

const CN_SCOPE: ProfileScope = { profileId: 'inst_main', region: 'CN' };

function makePlan(overrides?: Partial<LongTermPlanRecord>): LongTermPlanRecord {
  return {
    planId: 'plan_1',
    revision: 1,
    profileId: CN_SCOPE.profileId,
    region: CN_SCOPE.region,
    title: '奥伯龙 310 养成计划',
    goals: ['奥伯龙技能 10/10/10'],
    deadline: null,
    dailyApBudget: 288,
    allowApples: true,
    snapshotVersion: 1,
    dataVersion: '2026-05',
    markdownBody: '计划详情',
    status: 'active',
    priority: 1,
    reservedAllocations: {},
    steps: [],
    reminders: [],
    history: [],
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-02T00:00:00.000Z',
    ...overrides,
  };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

test('BattleRunStatistics prompt builders extract context, redact secrets, and request battle.traceDiff / runs.review', () => {
  const run: RuntimeRun = {
    runId: '11111111-1111-4111-8111-111111111111',
    taskId: 'battle_90pp_antioch',
    mode: 'Battle',
    nativeTaskId: 42,
    sequence: 5,
    status: 'failed',
    reason: 'battle_failed',
    details: {
      questId: 94061636,
      phase: 1,
      message:
        'Wave 3 NP short at C:\\Users\\alice\\AppData\\Local\\fgaa\\trace.json via 127.0.0.1:5555 Bearer supersecrettoken123',
      battle: {
        runs: 12,
        refills: 2,
        ceDrops: 1,
        withdraws: 3,
        totalTimeMs: 1_560_000,
        averageTimeMs: 130_000,
        minTurns: 3,
        maxTurns: 5,
        averageTurns: 3.4,
        materials: { '6503': 7, '6505': 4 },
      },
    },
    messages: [
      {
        protocol: 1,
        event: 'log',
        runId: '11111111-1111-4111-8111-111111111111',
        nativeTaskId: 42,
        sequence: 4,
        time: '2026-05-03T10:15:00.000Z',
        payload: { code: 'Wave3Turn3SkillMismatch' },
      },
    ],
    incomplete: false,
  };

  const ctx = battleStatsMod.extractBattleRunReviewContext({
    battle: run.details!.battle as Record<string, unknown>,
    run,
    configName: '安条克 90++ 6加成不换人',
    incident: {
      firstAnomalyCode: 'NP_SHORT_W3',
      firstAnomalyStep: 'wave3_turn3_np_check',
    },
    language: 'zh-CN',
  });

  assert.equal(ctx.configName, '安条克 90++ 6加成不换人');
  assert.equal(ctx.completedRuns, 12);
  assert.equal(ctx.failedRuns, 3);
  assert.equal(ctx.averageTimeMs, 130_000);
  assert.equal(ctx.reason, 'battle_failed');
  assert.equal(ctx.stage, 'wave3_turn3_np_check');
  assert.equal(ctx.materials?.length, 2);

  const failurePrompt = battleStatsMod.buildBattleFailureReviewPrompt(ctx);
  assert.match(failurePrompt, /安条克 90\+\+ 6加成不换人/);
  assert.match(failurePrompt, /完成 12 场/);
  assert.match(failurePrompt, /失败\/撤退 3 场/);
  assert.match(failurePrompt, /0:02:10/);
  assert.match(failurePrompt, /battle_failed/);
  assert.match(failurePrompt, /wave3_turn3_np_check/);
  assert.match(failurePrompt, /NP_SHORT_W3/);
  assert.match(failurePrompt, /battle\.traceDiff/);
  assert.match(failurePrompt, /runs\.review/);
  // Sensitive values in failureMessage must be redacted
  assert.equal(failurePrompt.includes('alice'), false);
  assert.equal(failurePrompt.includes('127.0.0.1:5555'), false);
  assert.equal(failurePrompt.includes('supersecrettoken123'), false);

  const syncPrompt = battleStatsMod.buildSyncDropsToPlanPrompt(ctx);
  assert.match(syncPrompt, /完成场次：12 场/);
  assert.match(syncPrompt, /#6503/);
  assert.match(syncPrompt, /runs\.review/);
  assert.match(syncPrompt, /plans\.recalculate/);
});

test('LogsPanel sanitizer strips local paths, credentials, tokens, IPs, and device serials', () => {
  const rawLines = [
    'Failed opening C:\\Users\\hepta\\Documents\\fgaa\\secret.json and D:\\Games\\FGO\\token.txt',
    'Mac path /Users/bob/Library/ApplicationSupport/fgaa and Android /data/user/0/com.fgaa.app/files/key',
    'Auth header Bearer eyJhbGciOiJIUzI1NiJ9.abcdef with sk-live1234567890abcdef and ghp_ABCDEF1234567890',
    'WebDAV https://myuser:mypassword@dav.example.com/fgaa?token=abc12345&key=xyz999',
    'ADB failed: adb -s RF8M901234X connect 192.168.1.42:16384 (emulator-5554, serial=DEV998877, password=hunter2)',
  ];

  const cleaned = rawLines.map((line) =>
    logsPanelMod.sanitizeLogLine(line, {
      deviceSerials: ['CUSTOM-SERIAL-999'],
      extraSecrets: ['MY_SECRET_PAT_VALUE'],
    }),
  );

  for (const text of cleaned) {
    assert.equal(text.includes('hepta'), false, text);
    assert.equal(text.includes('D:\\Games'), false, text);
    assert.equal(text.includes('/Users/bob'), false, text);
    assert.equal(text.includes('/data/user/0/com.fgaa.app'), false, text);
    assert.equal(text.includes('eyJhbGciOiJIUzI1NiJ9'), false, text);
    assert.equal(text.includes('sk-live1234567890abcdef'), false, text);
    assert.equal(text.includes('ghp_ABCDEF1234567890'), false, text);
    assert.equal(text.includes('myuser:mypassword'), false, text);
    assert.equal(text.includes('abc12345'), false, text);
    assert.equal(text.includes('RF8M901234X'), false, text);
    assert.equal(text.includes('192.168.1.42'), false, text);
    assert.equal(text.includes('emulator-5554'), false, text);
    assert.equal(text.includes('DEV998877'), false, text);
    assert.equal(text.includes('hunter2'), false, text);
  }

  const customCleaned = logsPanelMod.sanitizeLogLine(
    'Device CUSTOM-SERIAL-999 failed with MY_SECRET_PAT_VALUE',
    {
      deviceSerials: ['CUSTOM-SERIAL-999'],
      extraSecrets: ['MY_SECRET_PAT_VALUE'],
    },
  );
  assert.equal(customCleaned.includes('CUSTOM-SERIAL-999'), false);
  assert.equal(customCleaned.includes('MY_SECRET_PAT_VALUE'), false);
});

test('LogsPanel anomaly extractor prioritizes error/warning lines, supports fallback, and handles empty logs', () => {
  assert.equal(logsPanelMod.buildAnomalyLogAnalysisPrompt([]), null);

  const infoOnly: LogSnippetEntry[] = [
    { id: 'l1', timestamp: '2026-05-03T10:00:00.000Z', type: 'info', message: 'Connected device' },
    { id: 'l2', timestamp: '2026-05-03T10:00:05.000Z', type: 'success', message: 'Battle finished' },
  ];
  const fallbackRes = logsPanelMod.extractSanitizedAnomalyLogLines(infoOnly);
  assert.equal(fallbackRes.usedFallbackRecent, true);
  assert.equal(fallbackRes.lines.length, 2);

  const mixed: LogSnippetEntry[] = [
    { id: 'm1', timestamp: '2026-05-03T10:00:01.000Z', type: 'info', message: 'Start battle' },
    { id: 'm2', timestamp: '2026-05-03T10:00:02.000Z', type: 'warning', message: 'Support refresh retry #1' },
    { id: 'm3', timestamp: '2026-05-03T10:00:03.000Z', type: 'info', message: 'Wave 2 cleared' },
    {
      id: 'm4',
      timestamp: '2026-05-03T10:00:04.000Z',
      type: 'error',
      message: 'OCR failed on C:\\Users\\test\\img.png serial=ABC12345',
    },
  ];

  const extracted = logsPanelMod.extractSanitizedAnomalyLogLines(mixed, { maxLines: 10 });
  assert.equal(extracted.usedFallbackRecent, false);
  assert.equal(extracted.errorCount, 1);
  assert.equal(extracted.warningCount, 1);
  // Includes warning, preceding context of latest error, and the error itself
  assert.equal(extracted.lines.some((l) => l.includes('[WARNING] Support refresh retry #1')), true);
  assert.equal(extracted.lines.some((l) => l.includes('[ERROR] OCR failed')), true);
  assert.equal(extracted.lines.every((l) => !l.includes('C:\\Users\\test') && !l.includes('ABC12345')), true);

  const prompt = logsPanelMod.buildAnomalyLogAnalysisPrompt(mixed, { focusEntryId: 'm4' });
  assert.ok(prompt);
  assert.match(prompt, /累计错误 1 条、警告 1 条/);
  assert.match(prompt, /runs\.review/);
  assert.match(prompt, /battle\.traceDiff/);
  assert.equal(prompt.includes('C:\\Users\\test'), false);
  assert.equal(prompt.includes('ABC12345'), false);
});

test('buildPostRunRecalcSuggestion gates on active plans & runs, deduplicates runIds, and tracks dismissal', () => {
  const activePlan = makePlan();
  const draftPlan = makePlan({ planId: 'plan_draft', status: 'draft', title: '草稿计划' });
  const otherRegionPlan = makePlan({ planId: 'plan_jp', region: 'JP', title: 'JP 计划' });

  const run1: PostRunRecordSummary = {
    runId: 'run-001',
    settledAt: '2026-05-03T08:00:00.000Z',
    questKey: 'CN/94061636/1',
    completedRuns: 5,
    drops: { '6503': 3, '6505': 2 },
  };
  const run1Duplicate: PostRunRecordSummary = {
    runId: 'run-001',
    settledAt: '2026-05-03T08:00:00.000Z',
    questKey: 'CN/94061636/1',
    completedRuns: 5,
    drops: { '6503': 3, '6505': 2 },
  };
  const run2: PostRunRecordSummary = {
    runId: 'run-002',
    settledAt: '2026-05-03T09:00:00.000Z',
    questKey: 'CN/94061636/1',
    completedRuns: 4,
    drops: { '6503': 2 },
  };

  // No active plan in scope -> null
  assert.equal(
    postRunBannerMod.buildPostRunRecalcSuggestion({
      scope: CN_SCOPE,
      runs: [run1],
      activePlans: [draftPlan, otherRegionPlan],
    }),
    null,
  );

  // No completed runs -> null
  assert.equal(
    postRunBannerMod.buildPostRunRecalcSuggestion({
      scope: CN_SCOPE,
      runs: [{ ...run1, completedRuns: 0 }],
      activePlans: [activePlan],
    }),
    null,
  );

  // Deduplicates identical runId and builds structured suggestion
  const first = postRunBannerMod.buildPostRunRecalcSuggestion({
    scope: CN_SCOPE,
    runs: [run1, run1Duplicate],
    activePlans: [activePlan, draftPlan],
  });
  assert.ok(first);
  assert.equal(first.latestRunId, 'run-001');
  assert.equal(first.runRecordCount, 1);
  assert.equal(first.totalCompletedRuns, 5);
  assert.equal(first.totalDropCount, 5);
  assert.equal(first.primaryPlanTitle, '奥伯龙 310 养成计划');
  assert.match(first.prompt, /runs\.review/);
  assert.match(first.prompt, /plans\.recalculate/);
  assert.match(first.prompt, /奥伯龙 310 养成计划/);

  // Dismissed for latest runId -> suppressed
  assert.equal(
    postRunBannerMod.buildPostRunRecalcSuggestion({
      scope: CN_SCOPE,
      runs: [run1],
      activePlans: [activePlan],
      dismissedRunId: 'run-001',
    }),
    null,
  );

  // New run arrives after dismissed runId -> re-triggers counting ONLY new run(s)
  const afterNewRun = postRunBannerMod.buildPostRunRecalcSuggestion({
    scope: CN_SCOPE,
    runs: [run1, run2],
    activePlans: [activePlan],
    dismissedRunId: 'run-001',
  });
  assert.ok(afterNewRun);
  assert.equal(afterNewRun.latestRunId, 'run-002');
  assert.equal(afterNewRun.runRecordCount, 1);
  assert.equal(afterNewRun.totalCompletedRuns, 4);
  assert.equal(afterNewRun.totalDropCount, 2);
});

test('PostRunRecalcBanner extractors and scope-isolated dismissal storage work end-to-end', () => {
  const runtimeRuns: RuntimeRun[] = [
    {
      runId: 'run-rt-1',
      taskId: 'battle_x',
      mode: 'Battle',
      nativeTaskId: 1,
      sequence: 2,
      status: 'running', // Still running -> ignored
      details: { battle: { runs: 2 } },
      messages: [],
      incomplete: false,
    },
    {
      runId: 'run-rt-2',
      taskId: 'battle_x',
      mode: 'Battle',
      nativeTaskId: 2,
      sequence: 3,
      status: 'completed',
      details: {
        questId: 93000001,
        phase: 3,
        battle: { runs: 6, materials: { '6503': 4 } },
      },
      messages: [
        {
          protocol: 1,
          event: 'log',
          runId: 'run-rt-2',
          nativeTaskId: 2,
          sequence: 2,
          time: '2026-05-03T12:00:00.000Z',
          payload: { code: 'Done' },
        },
      ],
      incomplete: false,
    },
  ];

  const fromRt = postRunBannerMod.extractPostRunSummariesFromRuntimeRuns(runtimeRuns, CN_SCOPE);
  assert.equal(fromRt.length, 1);
  assert.equal(fromRt[0].runId, 'run-rt-2');
  assert.equal(fromRt[0].completedRuns, 6);
  assert.equal(fromRt[0].questKey, 'CN/93000001/3');

  const fromLogs = postRunBannerMod.extractPostRunSummariesFromBattleLogs(
    [
      {
        battleInstanceId: 'run-rt-2',
        profileId: CN_SCOPE.profileId,
        region: CN_SCOPE.region,
        questKey: 'CN/93000001/3',
        draftId: 'battle_x',
        settledAt: '2026-05-03T12:00:00.000Z',
        durationMs: 90_000,
        apSpent: 18,
        applesUsed: 0,
        sqUsed: 0,
        drops: { '6503': 4 },
        supportMisses: 0,
        stopReason: 'completed',
      },
    ],
    CN_SCOPE,
  );
  const merged = postRunBannerMod.mergePostRunSummaries(fromLogs, fromRt);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].completedRuns, 6);

  const storage = makeMemoryStorage();
  const jpScope: ProfileScope = { profileId: CN_SCOPE.profileId, region: 'JP' };
  assert.notEqual(
    postRunBannerMod.getPostRunRecalcDismissKey(CN_SCOPE),
    postRunBannerMod.getPostRunRecalcDismissKey(jpScope),
  );
  assert.equal(postRunBannerMod.readDismissedRunId(CN_SCOPE, storage), null);
  postRunBannerMod.writeDismissedRunId(CN_SCOPE, 'run-rt-2', storage);
  assert.equal(postRunBannerMod.readDismissedRunId(CN_SCOPE, storage), 'run-rt-2');
  assert.equal(postRunBannerMod.readDismissedRunId(jpScope, storage), null);
});

test('Five-locale coreUi bundles contain identical non-empty keys for logsExtra and automationAiLoop', () => {
  const locales = [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const;

  const expectedLogsExtra = Object.keys(coreUiZhCN.logsExtra).sort();
  const expectedLoop = Object.keys(coreUiZhCN.automationAiLoop).sort();

  for (const [lang, bundle] of locales) {
    assert.deepEqual(
      Object.keys(bundle.logsExtra).sort(),
      expectedLogsExtra,
      `logsExtra key mismatch for ${lang}`,
    );
    assert.deepEqual(
      Object.keys(bundle.automationAiLoop).sort(),
      expectedLoop,
      `automationAiLoop key mismatch for ${lang}`,
    );
    for (const [k, v] of Object.entries(bundle.logsExtra)) {
      assert.equal(typeof v === 'string' && v.trim().length > 0, true, `${lang}.logsExtra.${k}`);
    }
    for (const [k, v] of Object.entries(bundle.automationAiLoop)) {
      assert.equal(
        typeof v === 'string' && v.trim().length > 0,
        true,
        `${lang}.automationAiLoop.${k}`,
      );
    }
  }
});
