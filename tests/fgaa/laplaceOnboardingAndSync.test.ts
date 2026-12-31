import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import { createServer, type ViteDevServer } from 'vite';
import type { ProfileAccountSnapshot } from '../../src/fgaa/ai/accountSnapshot.ts';
import type { FgaConfig } from '../../src/fgaa/battleLibrary.ts';
import { chaldeaConfigKey } from '../../src/fgaa/chaldeaConfig.ts';
import { emptyFormation } from '../../src/fgaa/formation.ts';
import {
  chaldeaAccountLogin,
  resetLaplaceInvokeAdapter,
  setLaplaceInvokeAdapter,
} from '../../src/fgaa/laplace/laplaceWorkerClient.ts';
import type { ChaldeaPulledUserDataSummary } from '../../src/fgaa/laplace/types.ts';
import { laplaceEnUSDict } from '../../src/fgaa/locales/en-US/laplace.ts';
import { laplaceJaJPDict } from '../../src/fgaa/locales/ja-JP/laplace.ts';
import { laplaceKoKRDict } from '../../src/fgaa/locales/ko-KR/laplace.ts';
import { laplaceZhCN, laplaceZhCNDict } from '../../src/fgaa/locales/zh-CN/laplace.ts';
import { laplaceZhTWDict } from '../../src/fgaa/locales/zh-TW/laplace.ts';
import { buildMedusaSaberFormation } from '../../src/fgaa/medusaFixture.ts';
import { partyEditorConfigKey } from '../../src/fgaa/partyEditorConfig.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, String(v));
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
      clear: () => {
        mem.clear();
      },
    },
  });
}

let viteServer: ViteDevServer;
let LaplaceEditorMod: typeof import('../../src/fgaa/laplace/LaplaceVerticalEditor.tsx');
let AccountSyncMod: typeof import('../../src/fgaa/laplace/ChaldeaAccountSyncModal.tsx');
let testI18n: ReturnType<typeof i18next.createInstance>;

before(async () => {
  // Seed localStorage before Vite SSR loads battleStore so Zustand's getInitialState() reflects saved battle plans.
  localStorage.setItem(
    'fgaa.battle-library.v1',
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'cfg-ready',
          data: {
            autoskill_name: '90++ 冠位剑美杜莎',
            autoskill_cmd: 'a4',
            [chaldeaConfigKey]: {
              version: 1,
              region: 'cn',
              formation: buildMedusaSaberFormation(),
              quest: { id: 93000001, phase: 3 },
            },
          },
        },
        {
          id: 'cfg-no-quest',
          data: {
            autoskill_name: '纯编队草稿',
            autoskill_cmd: '',
            [chaldeaConfigKey]: {
              version: 1,
              region: 'cn',
              formation: buildMedusaSaberFormation(),
            },
          },
        },
      ],
    }),
  );

  testI18n = i18next.createInstance();
  await testI18n.init({
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    ns: ['fgaa'],
    defaultNS: 'fgaa',
    resources: {
      'zh-CN': {
        fgaa: laplaceZhCN,
      },
    },
    interpolation: { escapeValue: false },
  });

  viteServer = await createServer({
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  });
  LaplaceEditorMod = (await viteServer.ssrLoadModule(
    '/src/fgaa/laplace/LaplaceVerticalEditor.tsx',
  )) as typeof import('../../src/fgaa/laplace/LaplaceVerticalEditor.tsx');
  AccountSyncMod = (await viteServer.ssrLoadModule(
    '/src/fgaa/laplace/ChaldeaAccountSyncModal.tsx',
  )) as typeof import('../../src/fgaa/laplace/ChaldeaAccountSyncModal.tsx');
});

after(async () => {
  resetLaplaceInvokeAdapter();
  if (viteServer) {
    await viteServer.close();
  }
});

test('C-P0-2: evaluateSessionStartReadiness distinguishes empty, missing formation, missing quest, missing phase, and ready', () => {
  const { evaluateSessionStartReadiness, buildBasicCompatibleDraft } = LaplaceEditorMod;

  const empty = evaluateSessionStartReadiness({});
  assert.equal(empty.ready, false);
  assert.equal(empty.missingFormation, true);
  assert.equal(empty.missingQuest, true);
  assert.equal(empty.servantCount, 0);

  const emptyPartyOnly = evaluateSessionStartReadiness({
    formation: emptyFormation(),
    questRef: { questId: 93000001, phase: 3 },
  });
  assert.equal(emptyPartyOnly.ready, false);
  assert.equal(emptyPartyOnly.missingFormation, true);
  assert.equal(emptyPartyOnly.missingQuest, false);

  const formationNoQuest = evaluateSessionStartReadiness({
    formation: buildMedusaSaberFormation(),
  });
  assert.equal(formationNoQuest.ready, false);
  assert.equal(formationNoQuest.missingFormation, false);
  assert.equal(formationNoQuest.missingQuest, true);
  assert.ok(formationNoQuest.servantCount >= 1);

  const missingPhaseCfg: FgaConfig = {
    autoskill_name: '缺阶段配置',
    [chaldeaConfigKey]: {
      version: 1,
      region: 'cn',
      formation: buildMedusaSaberFormation(),
      quest: { id: 93000001, phase: null },
    },
  };
  const missingPhase = evaluateSessionStartReadiness({ configuration: missingPhaseCfg });
  assert.equal(missingPhase.ready, false);
  assert.equal(missingPhase.missingPhase, true);
  assert.equal(missingPhase.questIdWithoutPhase, 93000001);

  const readyCfg: FgaConfig = {
    autoskill_name: '就绪配置',
    [chaldeaConfigKey]: {
      version: 1,
      region: 'jp',
      formation: buildMedusaSaberFormation(),
      quest: { id: 93000001, phase: 3 },
    },
  };
  const ready = evaluateSessionStartReadiness({ configuration: readyCfg });
  assert.equal(ready.ready, true);
  assert.equal(ready.region, 'jp');
  assert.equal(ready.questRef?.questId, 93000001);
  assert.equal(ready.questRef?.phase, 3);

  // buildBasicCompatibleDraft keeps basic autoskill_cmd while stripping extended conditionalBattle & laplace meta
  const basicDraft = buildBasicCompatibleDraft({
    autoskillCmd: 'a1,4',
    extendedDraft: {
      autoskill_name: '测试方案',
      autoskill_cmd: 'a1,4',
      [partyEditorConfigKey]: {
        version: 1,
        conditionalBattle: { version: 1, turns: [{ id: 't1', wave: 1, turn: 1, actions: [] }] },
        runtimeUnsupported: true,
      },
      fgaa_laplace_meta: { version: 1 },
    },
  });
  assert.equal(basicDraft.autoskill_cmd, 'a1,4');
  assert.equal('fgaa_laplace_meta' in basicDraft, false);
  assert.equal((basicDraft[partyEditorConfigKey] as Record<string, unknown>).conditionalBattle, null);
  assert.equal((basicDraft[partyEditorConfigKey] as Record<string, unknown>).runtimeUnsupported, false);
});

test('C-P0-2: LaplaceVerticalEditor empty state replaces dead start button with 3-step actionable onboarding', () => {
  const { LaplaceVerticalEditor } = LaplaceEditorMod;

  const emptyHtml = renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n: testI18n },
      React.createElement(LaplaceVerticalEditor, { region: 'cn', onOpenTeamSearch: () => {} }),
    ),
  );

  // Must render all 3 actionable onboarding sections
  assert.match(emptyHtml, /data-testid="laplace-empty-onboarding"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-from-teams"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-from-library"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-temp-setup"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-open-teams-btn"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-library-select"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-load-library-btn"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-pick-formation-btn"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-pick-quest-btn"/);
  assert.match(emptyHtml, /data-testid="laplace-empty-start-temp-btn"/);
  assert.match(emptyHtml, /90\+\+ 冠位剑美杜莎/);
  assert.match(emptyHtml, /纯编队草稿/);
  assert.match(emptyHtml, /编队与关卡已就绪/);
  assert.match(emptyHtml, /需补选关卡/);
  // Dead standalone start button must NOT appear when nothing is configured
  assert.doesNotMatch(emptyHtml, /data-testid="laplace-start-session-btn"/);

  // When a valid configuration IS passed, the ready-to-start card and start button appear
  const readyHtml = renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n: testI18n },
      React.createElement(LaplaceVerticalEditor, {
        region: 'cn',
        configuration: {
          autoskill_name: '就绪配置',
          [chaldeaConfigKey]: {
            version: 1,
            region: 'cn',
            formation: buildMedusaSaberFormation(),
            quest: { id: 93000001, phase: 3 },
          },
        },
      }),
    ),
  );
  assert.match(readyHtml, /data-testid="laplace-empty-ready-card"/);
  assert.match(readyHtml, /data-testid="laplace-start-session-btn"/);

  // Source guards: no silent dead return in handleStartSession, and ChaldeaWikiPage wires onOpenTeamSearch
  const editorSrc = readFileSync(resolve(fgaaDir, 'laplace/LaplaceVerticalEditor.tsx'), 'utf8');
  assert.doesNotMatch(editorSrc, /if\s*\(!configuration\s*&&\s*!store\.formation\)\s*return;/);
  assert.match(editorSrc, /setStartGuideError\(message\)/);
  assert.match(editorSrc, /toast\.info\(message\)/);

  const wikiSrc = readFileSync(resolve(fgaaDir, 'chaldea/ChaldeaWikiPage.tsx'), 'utf8');
  assert.match(
    wikiSrc,
    /<LazyLaplaceVerticalEditor[\s\S]*?onOpenTeamSearch=\{\(\) => setLaplaceSubTab\('search'\)\}/,
  );
});

test('C-P1-2: chaldeaAccountLogin forwards server node to Rust backend and login UI shows localized nodes', async () => {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  setLaplaceInvokeAdapter(async <T,>(cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    return { loggedIn: true, username: 'Master', server: (args?.server as 'cn' | 'global') ?? 'cn' } as T;
  });

  await chaldeaAccountLogin({ username: 'alice', password: 'pw', server: 'cn' });
  await chaldeaAccountLogin({ username: 'bob', password: 'pw', server: 'global' });
  await chaldeaAccountLogin({ username: 'carol', password: 'pw' });

  assert.deepEqual(calls[0], {
    cmd: 'chaldea_account_login',
    args: { username: 'alice', password: 'pw', server: 'cn' },
  });
  assert.deepEqual(calls[1], {
    cmd: 'chaldea_account_login',
    args: { username: 'bob', password: 'pw', server: 'global' },
  });
  assert.deepEqual(calls[2], {
    cmd: 'chaldea_account_login',
    args: { username: 'carol', password: 'pw' },
  });

  // Verify Modal login source wires `server` and removes bare domain buttons
  const modalSrc = readFileSync(resolve(fgaaDir, 'laplace/ChaldeaAccountSyncModal.tsx'), 'utf8');
  assert.doesNotMatch(modalSrc, /api-cn\.chaldea\.center/);
  assert.doesNotMatch(modalSrc, /api\.chaldea\.center/);
  assert.match(modalSrc, /chaldeaAccountLogin\(\{\s*username:\s*username\.trim\(\),\s*password,\s*server,\s*\}\)/);
  assert.match(modalSrc, /data-testid="chaldea-tech-details"/);
  assert.match(modalSrc, /useState\(false\)/);
  assert.match(modalSrc, /laplace\.account\.serverCn/);
  assert.match(modalSrc, /laplace\.account\.serverGlobal/);

  // Verify SSR markup renders localized node buttons (ModalPortal is a no-op outside browser DOM, so verify direct logic & labels via t)
  assert.equal(testI18n.t('laplace.account.serverCn'), '国内节点');
  assert.equal(testI18n.t('laplace.account.serverGlobal'), '国际节点');
});

test('C-P1-2: conflict formatting displays readable Chinese entity names, fields, and growth stats without raw JSON', () => {
  const { resolveConflictDisplayInfo, formatSyncFieldValue } = AccountSyncMod;
  const t = (key: string, params?: Record<string, string | number>) =>
    String(testI18n.t(key, params));

  const snapshot: ProfileAccountSnapshot = {
    profileId: 'p1',
    region: 'cn',
    version: 3,
    updatedAt: '2026-12-21T08:00:00Z',
    inventory: {
      '6501': {
        itemId: '6501',
        name: '凶骨',
        category: 'material',
        quantity: 250,
        coverage: 'confirmed',
        meta: { source: 'manual_entry', observedAt: '2026-12-21T08:00:00Z', confidence: 1, manuallyCorrected: true },
      },
    },
    servants: {
      svt_105600: {
        instanceId: 'svt_105600',
        servantId: 105600,
        name: '美杜莎〔Saber〕',
        level: 120,
        npLevel: 5,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        meta: { source: 'manual_entry', observedAt: '2026-12-21T08:00:00Z', confidence: 1, manuallyCorrected: true },
      },
    },
    craftEssences: {},
    mysticCodes: {},
    classBoards: {},
    grandClassBoards: {},
    questUnlocks: {},
    coverageByDomain: {
      inventory: { state: 'confirmed' },
      servants_skill_list: { state: 'confirmed' },
      servants_detail: { state: 'confirmed' },
      class_boards: { state: 'unscanned' },
      grand_boards: { state: 'unscanned' },
      craft_essences: { state: 'unscanned' },
      mystic_codes: { state: 'unscanned' },
    },
    reviewQueue: [],
  };

  const pulled: ChaldeaPulledUserDataSummary = {
    schemaVersion: 4,
    users: [{ userKey: 'u1', name: 'Main', servantCount: 1, ceCount: 0, itemCount: 1 }],
    mappedSnapshot: {
      inventory: [{ itemId: '6501', name: '凶骨', quantity: 180 }],
      servants: [
        {
          instanceId: 'svt_105600',
          servantId: 105600,
          name: '美杜莎〔Saber〕',
          level: 90,
          npLevel: 1,
          skills: [9, 9, 9],
          appendSkills: [0, 0, 0, 0, 0],
        },
      ],
      craftEssences: [],
      mysticCodes: [],
      classBoards: {},
      grandClassBoards: {},
    },
  };

  const matInfo = resolveConflictDisplayInfo(
    {
      reviewId: 'c1',
      entityType: 'inventory',
      entityKey: '6501',
      field: 'quantity',
      reason: 'manual_correction_conflict',
      previousValue: 250,
      observedValue: 180,
      confidence: 1,
      resolved: false,
    },
    snapshot,
    pulled,
    t,
  );
  assert.equal(matInfo.entityTypeLabel, '素材');
  assert.equal(matInfo.entityName, '凶骨');
  assert.equal(matInfo.fieldLabel, '持有数量');
  assert.equal(matInfo.localText, '250');
  assert.equal(matInfo.chaldeaText, '180');

  const svtInfo = resolveConflictDisplayInfo(
    {
      reviewId: 'c2',
      entityType: 'servant',
      entityKey: 'svt_105600',
      field: 'growth',
      reason: 'manual_correction_conflict',
      previousValue: { level: 120, npLevel: 5, skills: [10, 10, 10] },
      observedValue: { level: 90, npLevel: 1, skills: [9, 9, 9] },
      confidence: 1,
      resolved: false,
    },
    snapshot,
    pulled,
    t,
  );
  assert.equal(svtInfo.entityTypeLabel, '从者');
  assert.equal(svtInfo.entityName, '美杜莎〔Saber〕');
  assert.equal(svtInfo.fieldLabel, '等级 / 宝具 / 技能');
  assert.equal(svtInfo.localText, 'Lv.120 · 5宝 · 技能 10/10/10');
  assert.equal(svtInfo.chaldeaText, 'Lv.90 · 1宝 · 技能 9/9/9');
  assert.doesNotMatch(svtInfo.localText, /[{}"]/);

  // Skill array & null formatting
  assert.equal(formatSyncFieldValue([9, 9, 10], undefined, t), '9/9/10');
  assert.equal(formatSyncFieldValue(null, undefined, t), '未记录');
});

test('C-P0-2 & C-P1-2: 5-locale laplace.ts parity, jargon cleanup, and UI theme token compliance', () => {
  const dicts: Array<[string, Record<string, string>]> = [
    ['zh-CN', laplaceZhCNDict],
    ['zh-TW', laplaceZhTWDict],
    ['en-US', laplaceEnUSDict],
    ['ja-JP', laplaceJaJPDict],
    ['ko-KR', laplaceKoKRDict],
  ];

  const baseKeys = Object.keys(laplaceZhCNDict).sort();
  for (const [locale, dict] of dicts) {
    assert.deepEqual(
      Object.keys(dict).sort(),
      baseKeys,
      `Locale ${locale} laplace.ts keys must match zh-CN exactly`,
    );
    for (const [k, v] of Object.entries(dict)) {
      assert.ok(typeof v === 'string' && v.trim().length > 0, `${locale}:${k} must be non-empty`);
    }
  }

  // Player-friendly zh-CN rewrites verified
  assert.equal(laplaceZhCNDict['wiki.tabSandbox'], '战斗模拟器');
  assert.equal(laplaceZhCNDict['writeback.savePhase3'], '保存为新战斗配置');
  assert.equal(laplaceZhCNDict['writeback.generatedCmd'], '技能指令预览');
  assert.equal(laplaceZhCNDict['writeback.applyCmd'], '仅保存基础兼容指令');
  assert.equal(laplaceZhCNDict['account.serverCn'], '国内节点');
  assert.equal(laplaceZhCNDict['account.serverGlobal'], '国际节点');
  assert.equal(laplaceZhCNDict['account.previewPatchBtn'], '检查将更新的项目');
  assert.equal(laplaceZhCNDict['account.techDetailsTitle'], '查看技术详情');

  // Eliminated developer jargon across zh-CN & zh-TW
  const zhCombined = [...Object.values(laplaceZhCNDict), ...Object.values(laplaceZhTWDict)].join('\n');
  for (const banned of [
    '竖版 Laplace 沙盒',
    '直版 Laplace 沙盒',
    '三阶段扩展方案',
    '三階段擴充方案',
    '生成的 autoskill_cmd',
    '產生的 autoskill_cmd',
    '基线透传',
    '基線透傳',
    'sq_plan',
    'glpk',
    'chaldea_import',
    '基线 UserData',
    '基線 UserData',
  ]) {
    assert.equal(zhCombined.includes(banned), false, `Removed jargon "${banned}" must not remain in zh locales`);
  }

  // Theme token guard on all modified Laplace components
  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  for (const rel of [
    'laplace/LaplaceVerticalEditor.tsx',
    'laplace/ChaldeaAccountSyncModal.tsx',
    'laplace/ChaldeaTeamsSearchPage.tsx',
  ]) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.doesNotMatch(src, forbiddenColorPattern, `${rel} must use MXU theme variables`);
  }
});
