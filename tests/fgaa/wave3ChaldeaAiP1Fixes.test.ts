import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { createServer, type ViteDevServer } from 'vite';

import { aiEnUS } from '../../src/fgaa/locales/en-US/ai.ts';
import { aiToolsEnUS } from '../../src/fgaa/locales/en-US/aiTools.ts';
import { laplaceEnUSDict } from '../../src/fgaa/locales/en-US/laplace.ts';
import { ugcEnUS } from '../../src/fgaa/locales/en-US/ugc.ts';
import { wikiEnUS } from '../../src/fgaa/locales/en-US/wiki.ts';
import { wikiLocEnUS } from '../../src/fgaa/locales/en-US/wikiLoc.ts';

import { aiJaJP } from '../../src/fgaa/locales/ja-JP/ai.ts';
import { aiToolsJaJP } from '../../src/fgaa/locales/ja-JP/aiTools.ts';
import { laplaceJaJPDict } from '../../src/fgaa/locales/ja-JP/laplace.ts';
import { ugcJaJP } from '../../src/fgaa/locales/ja-JP/ugc.ts';
import { wikiJaJP } from '../../src/fgaa/locales/ja-JP/wiki.ts';
import { wikiLocJaJP } from '../../src/fgaa/locales/ja-JP/wikiLoc.ts';

import { aiKoKR } from '../../src/fgaa/locales/ko-KR/ai.ts';
import { aiToolsKoKR } from '../../src/fgaa/locales/ko-KR/aiTools.ts';
import { laplaceKoKRDict } from '../../src/fgaa/locales/ko-KR/laplace.ts';
import { ugcKoKR } from '../../src/fgaa/locales/ko-KR/ugc.ts';
import { wikiKoKR } from '../../src/fgaa/locales/ko-KR/wiki.ts';
import { wikiLocKoKR } from '../../src/fgaa/locales/ko-KR/wikiLoc.ts';

import { aiZhCN } from '../../src/fgaa/locales/zh-CN/ai.ts';
import { aiToolsZhCN } from '../../src/fgaa/locales/zh-CN/aiTools.ts';
import { laplaceZhCNDict } from '../../src/fgaa/locales/zh-CN/laplace.ts';
import { ugcZhCN } from '../../src/fgaa/locales/zh-CN/ugc.ts';
import { wikiZhCN } from '../../src/fgaa/locales/zh-CN/wiki.ts';
import { wikiLocZhCN, wikiLocZhCNDict } from '../../src/fgaa/locales/zh-CN/wikiLoc.ts';

import { aiZhTW } from '../../src/fgaa/locales/zh-TW/ai.ts';
import { aiToolsZhTW } from '../../src/fgaa/locales/zh-TW/aiTools.ts';
import { laplaceZhTWDict } from '../../src/fgaa/locales/zh-TW/laplace.ts';
import { ugcZhTW } from '../../src/fgaa/locales/zh-TW/ugc.ts';
import { wikiZhTW } from '../../src/fgaa/locales/zh-TW/wiki.ts';
import { wikiLocZhTW } from '../../src/fgaa/locales/zh-TW/wikiLoc.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let sandboxWorkspaceMod: typeof import('../../src/fgaa/ai/sandboxWorkspace.ts');
let sandboxPanelMod: typeof import('../../src/fgaa/ai/SandboxWorkspacePanel.tsx');
let skillProgressMod: typeof import('../../src/fgaa/ai/SkillProgressCard.tsx');
let postRunRecalcMod: typeof import('../../src/fgaa/ai/PostRunRecalcBanner.tsx');
let accountScanBridgeMod: typeof import('../../src/fgaa/ai/accountScanBridge.ts');
let accountSnapshotMod: typeof import('../../src/fgaa/ai/accountSnapshot.ts');
let accountScanCardMod: typeof import('../../src/fgaa/ai/AccountScanReviewCard.tsx');
let aiPageMod: typeof import('../../src/fgaa/ai/AiAssistantPage.tsx');
let ugcPlazaMod: typeof import('../../src/fgaa/ugc/UgcPlazaModal.tsx');
let verificationBadgeMod: typeof import('../../src/fgaa/ugc/VerificationBadge.tsx');
let externalSkillsMod: typeof import('../../src/fgaa/ugc/ExternalSkillsPanel.tsx');
let laplaceEditorMod: typeof import('../../src/fgaa/laplace/LaplaceVerticalEditor.tsx');
let battleSessionMod: typeof import('../../src/fgaa/laplace/useBattleSessionStore.ts');
let catalogPickerMod: typeof import('../../src/fgaa/CatalogPicker.tsx');

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: mxuI18n.default }, node),
  );
}

function collectLeafKeys(
  obj: unknown,
  prefix = '',
  out = new Map<string, string>(),
): Map<string, string> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.set(full, value);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      collectLeafKeys(value, full, out);
    }
  }
  return out;
}

function stripDetailsBlocks(html: string): string {
  return html.replace(/<details\b[\s\S]*?<\/details>/g, '');
}

before(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
      clear: () => {
        storage.clear();
      },
    },
  });

  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave3-chaldea-ai-p1-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    ssr: { noExternal: ['zustand'] },
    plugins: [
      {
        name: 'zustand-ssr-live-state',
        transform(code, id) {
          if (id.includes('zustand') && code.includes('api.getInitialState()')) {
            return code.replaceAll('api.getInitialState()', 'api.getState()');
          }
          return null;
        },
      },
    ],
    appType: 'custom',
  });

  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  await mxuI18n.setLanguage('zh-CN');
  await fgaaI18n.ensureFgaaLocaleLoaded('zh-CN');

  sandboxWorkspaceMod = await server.ssrLoadModule('/src/fgaa/ai/sandboxWorkspace.ts');
  sandboxPanelMod = await server.ssrLoadModule('/src/fgaa/ai/SandboxWorkspacePanel.tsx');
  skillProgressMod = await server.ssrLoadModule('/src/fgaa/ai/SkillProgressCard.tsx');
  postRunRecalcMod = await server.ssrLoadModule('/src/fgaa/ai/PostRunRecalcBanner.tsx');
  accountScanBridgeMod = await server.ssrLoadModule('/src/fgaa/ai/accountScanBridge.ts');
  accountSnapshotMod = await server.ssrLoadModule('/src/fgaa/ai/accountSnapshot.ts');
  accountScanCardMod = await server.ssrLoadModule('/src/fgaa/ai/AccountScanReviewCard.tsx');
  aiPageMod = await server.ssrLoadModule('/src/fgaa/ai/AiAssistantPage.tsx');
  ugcPlazaMod = await server.ssrLoadModule('/src/fgaa/ugc/UgcPlazaModal.tsx');
  verificationBadgeMod = await server.ssrLoadModule('/src/fgaa/ugc/VerificationBadge.tsx');
  externalSkillsMod = await server.ssrLoadModule('/src/fgaa/ugc/ExternalSkillsPanel.tsx');
  laplaceEditorMod = await server.ssrLoadModule('/src/fgaa/laplace/LaplaceVerticalEditor.tsx');
  battleSessionMod = await server.ssrLoadModule('/src/fgaa/laplace/useBattleSessionStore.ts');
  catalogPickerMod = await server.ssrLoadModule('/src/fgaa/CatalogPicker.tsx');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// C-P1-1: AI Sandbox / Progress Card / Post-Run Recalc Banner Jargon & Folding
// ============================================================================

test('C-P1-1: SandboxWorkspacePanel & SkillProgressCard remove sandbox jargon and fold op.path/JSON diff/baselineVersion/targetId/artifactRefs', () => {
  const manager = new sandboxWorkspaceMod.SandboxWorkspaceManager();
  const scope = { profileId: 'default', region: 'CN' as const };
  const ws = manager.create({
    scope,
    targetId: 'party_90pp_internal_id',
    baselineVersion: 'v42-sha-baseline',
    baseline: { turn1: { skill: 'a' } },
  });
  manager.addCandidate(ws.workspaceId, scope, {
    label: '优化第 2 面礼装配置',
    draft: { turn1: { skill: 'a' }, formation: { slots: [{ ceId: 9407120 }] } },
    metrics: { unverifiedItems: [] },
    operations: [
      {
        opId: 'op_ce_swap',
        category: 'battle_slot',
        path: 'formation.slots[0].ceId',
        label: '1 号位切换为 50NP 活动礼装',
        before: 9400340,
        after: 9407120,
      },
    ],
  });

  const panelHtml = renderWithI18n(
    React.createElement(sandboxPanelMod.SandboxWorkspacePanel, { manager, scope }),
  );
  // Natural Chinese header, zero "沙盒"
  assert.match(panelHtml, /修改预览与确认/);
  assert.doesNotMatch(panelHtml, /沙盒/);

  // First layer shows readable candidate & operation label, but hides technical metadata
  const firstLayer = stripDetailsBlocks(panelHtml);
  assert.match(firstLayer, /优化第 2 面礼装配置/);
  assert.match(firstLayer, /1 号位切换为 50NP 活动礼装/);
  assert.doesNotMatch(firstLayer, /v42-sha-baseline/);
  assert.doesNotMatch(firstLayer, /party_90pp_internal_id/);
  assert.doesNotMatch(firstLayer, /formation\.slots\[0\]\.ceId/);
  assert.doesNotMatch(firstLayer, /9407120/);

  // Full technical details remain reachable inside folded <details> blocks
  assert.match(panelHtml, /data-testid="sandbox-workspace-tech-details"/);
  assert.match(panelHtml, /data-testid="sandbox-tech-details-/);
  assert.match(panelHtml, /v42-sha-baseline/);
  assert.match(panelHtml, /party_90pp_internal_id/);
  assert.match(panelHtml, /formation\.slots\[0\]\.ceId/);
  assert.match(panelHtml, /9407120/);

  // SkillProgressCard folds artifactRefs into technical details
  const cardHtml = renderWithI18n(
    React.createElement(skillProgressMod.SkillProgressCard, {
      card: {
        taskId: 'job_1',
        title: '配队核验',
        status: 'completed',
        expanded: true,
        activeStepId: 'st_1',
        updatedAt: '2026-12-28T08:00:00Z',
        stages: [
          {
            stepId: 'st_1',
            skillId: 'verify_battle',
            title: '0.90 乱数模拟复算',
            status: 'completed',
            artifactRefs: ['art_battle_trace_9981', 'art_damage_table_9982'],
          },
        ],
      },
    }),
  );
  const cardFirstLayer = stripDetailsBlocks(cardHtml);
  assert.match(cardFirstLayer, /0\.90 乱数模拟复算/);
  assert.doesNotMatch(cardFirstLayer, /art_battle_trace_9981/);
  assert.match(cardHtml, /data-testid="skill-progress-tech-details"/);
  assert.match(cardHtml, /art_battle_trace_9981/);
});

test('C-P1-1: PostRunRecalcBanner produces natural visible bubble text while routing raw tool prompt through hidden context', () => {
  const suggestion = postRunRecalcMod.buildPostRunRecalcSuggestion({
    scope: { profileId: 'default', region: 'CN' },
    activePlans: [
      {
        planId: 'plan_morgan_01',
        profileId: 'default',
        region: 'CN',
        title: '摩根 120 级养成',
        status: 'active',
        updatedAt: '2026-12-28T07:00:00Z',
      } as Parameters<typeof postRunRecalcMod.buildPostRunRecalcSuggestion>[0]['activePlans'][number],
    ],
    runs: [
      {
        runId: 'run_1',
        configName: '90pp',
        completedRuns: 10,
        settledAt: '2026-12-28T07:30:00Z',
        drops: { '6501': 12 },
      },
      {
        runId: 'run_2',
        configName: '90pp',
        completedRuns: 5,
        settledAt: '2026-12-28T07:45:00Z',
        drops: { '6501': 8 },
      },
    ],
  });

  assert.ok(suggestion, 'Expected a post-run recalc suggestion');
  // Visible bubble text is natural Chinese with zero raw engineering parameters
  assert.match(suggestion.displayText, /摩根 120 级养成/);
  assert.match(suggestion.displayText, /15/);
  assert.doesNotMatch(suggestion.displayText, /planId=|runs\.review|plans\.recalculate/);
  // Underlying hidden tool prompt still instructs the model cleanly
  assert.match(suggestion.prompt, /runs\.review/);
  assert.match(suggestion.prompt, /plans\.recalculate/);
  assert.match(suggestion.prompt, /plan_morgan_01/);

  // Verify AiAssistantPage routes hidden context via HIDDEN_CONTEXT_ATTACHMENT_MIME
  assert.equal(aiPageMod.HIDDEN_CONTEXT_ATTACHMENT_MIME, 'application/x-fgaa-hidden-context');
  const aiSrc = readFileSync(resolve(fgaaDir, 'ai/AiAssistantPage.tsx'), 'utf8');
  assert.match(aiSrc, /HIDDEN_CONTEXT_ATTACHMENT_MIME/);
  assert.match(aiSrc, /hiddenContext:\s*hiddenCtx/);
  assert.match(aiSrc, /a\.mimeType !== HIDDEN_CONTEXT_ATTACHMENT_MIME/);
});

// ============================================================================
// C-P1-3: UgcPlazaModal 4-Layer Top Slimming, Quest-By-Name Search & VerificationBadge
// ============================================================================

test('C-P1-3: UgcPlazaModal helper logic (source selector, Box-first default sort, filter badge count)', () => {
  const {
    shouldShowSourceSelector,
    resolveDefaultPlazaSortMode,
    countActivePlazaFilters,
  } = ugcPlazaMod;

  // Source selector hidden when only official source exists
  assert.equal(shouldShowSourceSelector([]), false);
  assert.equal(shouldShowSourceSelector([{ id: 'official', enabled: true }]), false);
  assert.equal(
    shouldShowSourceSelector([
      { id: 'official', enabled: true },
      { id: 'mirror', enabled: false },
    ]),
    false,
  );
  assert.equal(
    shouldShowSourceSelector([
      { id: 'official', enabled: true },
      { id: 'community_cn', enabled: true },
    ]),
    true,
  );
  assert.equal(shouldShowSourceSelector([{ id: 'custom_only', enabled: true }]), true);

  // Box-first default sort when local Box exists
  assert.equal(resolveDefaultPlazaSortMode(true), 'box_smart');
  assert.equal(resolveDefaultPlazaSortMode(false), 'default');

  // Filter badge count across plaza kinds & guest vs logged-in
  assert.equal(
    countActivePlazaFilters({
      kind: 'party',
      isLoggedIn: false,
      mineOnly: true, // guest mode ignores mineOnly
      plazaFilters: {
        minPassRate95: true,
        excludeCritLuck: true,
        excludeMismatch: false,
        hideWaivedUnverified: false,
      },
    }),
    2,
  );
  assert.equal(
    countActivePlazaFilters({
      kind: 'party',
      isLoggedIn: true,
      mineOnly: true,
      plazaFilters: {
        minPassRate95: true,
        excludeCritLuck: true,
        excludeMismatch: true,
        hideWaivedUnverified: true,
      },
    }),
    5,
  );
  assert.equal(
    countActivePlazaFilters({
      kind: 'localization',
      locModuleFilter: 'skills',
    }),
    1,
  );
});

test('C-P1-3: VerificationBadge folds profile/dataVersion/capabilityVersion into Verification Details and UgcPlazaModal enforces streamlined structure', () => {
  const detailHtml = renderWithI18n(
    React.createElement(verificationBadgeMod.VerificationBadge, {
      status: 'verified',
      variant: 'detail',
      verification: {
        chaldeaDataVersion: '2026.12.20-cn',
        capabilityVersion: 'cap-v4.2',
        simulationProof: {
          passRate: 1.0,
          execSafePassRate: 0.98,
          profile: 'exhaustive_rng_v2',
          sampleCount: 100,
          assumedRequirements: {
            requiresOrderChange: false,
            usesCritLuck: false,
            minClassBoardScores: {},
            minGrandBoardScore: 0,
          },
          planFingerprint: 'fp_test',
          proofDigest: 'dig_test',
        },
      } as NonNullable<
        Parameters<typeof verificationBadgeMod.VerificationBadge>[0]['verification']
      >,
    }),
  );

  const firstLayer = stripDetailsBlocks(detailHtml);
  assert.match(firstLayer, /本机复算一致/);
  assert.doesNotMatch(firstLayer, /exhaustive_rng_v2/);
  assert.doesNotMatch(firstLayer, /2026\.12\.20-cn/);
  assert.doesNotMatch(firstLayer, /cap-v4\.2/);

  // Folded inside "验证详情"
  assert.match(detailHtml, /data-testid="ugc-verification-tech-details"/);
  assert.match(detailHtml, /验证详情/);
  assert.match(detailHtml, /exhaustive_rng_v2/);
  assert.match(detailHtml, /2026\.12\.20-cn/);
  assert.match(detailHtml, /cap-v4\.2/);

  // Structural checks on UgcPlazaModal
  const plazaSrc = readFileSync(resolve(fgaaDir, 'ugc/UgcPlazaModal.tsx'), 'utf8');
  assert.match(plazaSrc, /data-testid="ugc-plaza-more-menu-btn"/);
  assert.match(plazaSrc, /data-testid="ugc-plaza-import-url-modal"/);
  assert.match(plazaSrc, /data-testid="ugc-plaza-filter-modal"/);
  assert.match(plazaSrc, /mobileVariant="sheet"/);
  assert.doesNotMatch(plazaSrc, /ugc\.plaza\.storageMode/);
  assert.doesNotMatch(plazaSrc, /nav\.ugc\.publishSizeHint/);
  assert.equal(ugcZhCN.ugc.plaza.buildManual, '无账号手动复制发帖');
  assert.equal(ugcZhCN.ugc.plaza.modeGraphql, '已登录');
});

// ============================================================================
// C-P1-4: AccountScanReviewCard Plain Safety Copy, Localized Scope & Multi-Select
// ============================================================================

test('C-P1-4: AccountScanReviewCard localizes draft.scope, removes FGAA_RUN/AccountScan/MaaFramework jargon, and defaults to multi-select materials+servants', () => {
  const {
    ACCOUNT_SCAN_SCOPE_ORDER,
    DEFAULT_ACCOUNT_SCAN_SCOPES,
    getAccountScanScopeLabelKey,
    AccountScanReviewCard,
  } = accountScanCardMod;

  assert.deepEqual([...DEFAULT_ACCOUNT_SCAN_SCOPES], ['materials', 'servants']);
  assert.deepEqual([...ACCOUNT_SCAN_SCOPE_ORDER], [
    'materials',
    'servants',
    'craft_essences',
    'class_boards',
    'grand_class_boards',
  ]);
  assert.equal(getAccountScanScopeLabelKey('materials'), 'ai.accountScan.scopeMaterials');
  assert.equal(getAccountScanScopeLabelKey('servants'), 'ai.accountScan.scopeServants');
  assert.equal(getAccountScanScopeLabelKey('servant'), 'ai.accountScan.scopeServants');
  assert.equal(getAccountScanScopeLabelKey('craft_essences'), 'ai.accountScan.scopeCraftEssences');
  assert.equal(getAccountScanScopeLabelKey('ce'), 'ai.accountScan.scopeCraftEssences');
  assert.equal(getAccountScanScopeLabelKey('servant_skills'), 'ai.accountScan.scopeServantSkills');
  assert.equal(
    getAccountScanScopeLabelKey('servant_append_skills'),
    'ai.accountScan.scopeServantAppendSkills',
  );
  assert.equal(getAccountScanScopeLabelKey('servant_np'), 'ai.accountScan.scopeServantNp');
  assert.equal(getAccountScanScopeLabelKey('servant_bond'), 'ai.accountScan.scopeServantBond');
  assert.equal(getAccountScanScopeLabelKey('class_boards'), 'ai.accountScan.scopeClassBoards');
  assert.equal(getAccountScanScopeLabelKey('class_board'), 'ai.accountScan.scopeClassBoards');
  assert.equal(
    getAccountScanScopeLabelKey('grand_class_boards'),
    'ai.accountScan.scopeGrandBoards',
  );
  assert.equal(
    getAccountScanScopeLabelKey('grand_class_board'),
    'ai.accountScan.scopeGrandBoards',
  );

  const reviewStore = new accountScanBridgeMod.AccountScanReviewStore();
  const snapshotStore = new accountSnapshotMod.AccountSnapshotStore();
  const scope = { profileId: 'default', region: 'CN' as const };
  reviewStore.stageDraft({
    draftId: 'draft_p1_4_mat',
    runId: 'run_p1_4',
    profileId: 'default',
    region: 'CN',
    scope: 'materials',
    category: 'materials',
    server: 'Cn',
    stopReason: 'end_of_list',
    scannedScreens: 3,
    readOnlyEnforced: true,
    tapsEmitted: 2,
    swipesEmitted: 3,
    hasContinuityGap: false,
    verifiedRows: [
      {
        rowKey: 'mat_6501',
        entityId: 6501,
        entityType: 'material',
        name: '极光之钢',
        quantity: 120,
        confidence: 0.99,
        needsReview: false,
      },
    ],
    pendingReviewRows: [
      {
        rowKey: 'mat:6505',
        entityId: 6505,
        displayName: '凶骨',
        confidence: 0.68,
        fields: { count: '230' },
      },
    ],
    capturedAt: '2026-12-28T08:00:00Z',
    status: 'pending_review',
  });
  reviewStore.stageDraft({
    draftId: 'draft_p1_4_cb',
    runId: 'run_p1_4_2',
    profileId: 'default',
    region: 'CN',
    scope: 'class_boards',
    category: 'class_boards',
    server: 'Cn',
    stopReason: 'end_of_list',
    scannedScreens: 1,
    readOnlyEnforced: true,
    tapsEmitted: 0,
    swipesEmitted: 1,
    hasContinuityGap: false,
    verifiedRows: [],
    pendingReviewRows: [],
    capturedAt: '2026-12-28T08:01:00Z',
    status: 'pending_review',
  });

  reviewStore.stageDraft({
    draftId: 'draft_p1_4_svt',
    runId: 'run_p1_4_3',
    profileId: 'default',
    region: 'CN',
    scope: 'servants',
    category: 'SERVANT_ROSTER',
    server: 'Cn',
    stopReason: 'COMPLETED_WITH_PENDING_REVIEW',
    scannedScreens: 2,
    readOnlyEnforced: true,
    tapsEmitted: 0,
    navigationTapsEmitted: 4,
    mutatingTapsEmitted: 0,
    restoredFilterState: false,
    swipesEmitted: 1,
    hasContinuityGap: false,
    verifiedRows: [
      {
        rowKey: 'svt:2800900',
        entityId: 2800900,
        displayName: 'テュフォン・エフェメロス',
        confidence: 0.96,
        fields: {
          servantId: '2800900',
          level: '120',
          npLevel: '5',
          bondLevel: '15',
          skills: '10/10/10',
          appendSkills: '-/10/-/6/-',
        },
      },
    ],
    pendingReviewRows: [
      {
        rowKey: 'svt_tile:r0:c0:lv100_100',
        entityId: null,
        displayName: 'servant_tile_r0_c0',
        confidence: 0.35,
        fields: { level: '100', servantName: null, visionStatus: 'truncated' },
      },
    ],
    capturedAt: '2026-12-28T08:02:00Z',
    status: 'pending_review',
  });
  reviewStore.stageDraft({
    draftId: 'draft_p1_4_ce',
    runId: 'run_p1_4_4',
    profileId: 'default',
    region: 'CN',
    scope: 'craft_essences',
    category: 'CRAFT_ESSENCE_LIST',
    server: 'Cn',
    stopReason: 'COMPLETED_VERIFIED',
    scannedScreens: 2,
    readOnlyEnforced: true,
    tapsEmitted: 0,
    navigationTapsEmitted: 3,
    mutatingTapsEmitted: 0,
    swipesEmitted: 1,
    hasContinuityGap: false,
    verifiedRows: [
      {
        rowKey: 'ce:9400340',
        entityId: 9400340,
        displayName: '黒の聖杯',
        confidence: 0.96,
        fields: { ceId: '9400340', level: '100', mlb: 'true' },
      },
    ],
    pendingReviewRows: [],
    capturedAt: '2026-12-28T08:03:00Z',
    status: 'pending_review',
  });

  const html = renderWithI18n(
    React.createElement(AccountScanReviewCard, {
      reviewStore,
      snapshotStore,
      scope,
      wikiIndex: {
        items: [],
        servants: [
          {
            id: 2800900,
            collectionNo: 441,
            nameCn: '堤丰·厄斐墨洛斯',
            nameJp: 'テュフォン・エフェメロス',
            nameEn: 'Typhon Ephemeros',
            aliases: [],
            classId: 28,
            className: 'Pretender',
            rarity: 5,
            cost: 16,
            cards: [1, 1, 2, 2, 3],
            npCard: 2,
            npType: 'aoe',
            atkMax: 12000,
            hpMax: 14000,
            gender: 'female',
            attribute: 'earth',
            icon: null,
            classIcon: null,
            obtain: 'limited',
            svtType: 'normal',
            shardFile: 'svt_2800900.json',
          },
        ],
        craftEssences: [
          {
            id: 9400340,
            collectionNo: 48,
            nameCn: '黑之圣杯',
            nameJp: '黒の聖杯',
            nameEn: 'The Black Grail',
            aliases: [],
            rarity: 5,
            cost: 12,
            atkMax: 2400,
            hpMax: 0,
            icon: null,
            equipFace: null,
            category: 'normal',
            bondSvtId: null,
            skillBrief: '',
            shardFile: 'ce_9400340.json',
          },
        ],
      },
      onTriggerScans: async () => ({ ok: true }),
    }),
  );

  // Plain safety copy and localized scope names
  assert.match(html, /自动扫描游戏内素材与从者/);
  assert.match(html, /绝不消耗体力或点击强化/);
  assert.match(html, /安全只读校验通过/);
  assert.match(html, /素材库存/);
  assert.match(html, /概念礼装/);
  assert.match(html, /职阶星图/);
  assert.match(html, /开始安全扫描 \(2 项\)/);

  // Multi-select checkboxes for all 5 primary scopes + collapsed progressive advanced options
  assert.match(html, /data-testid="account-scan-scope-materials"/);
  assert.match(html, /data-testid="account-scan-scope-servants"/);
  assert.match(html, /data-testid="account-scan-scope-craft_essences"/);
  assert.match(html, /data-testid="account-scan-scope-class_boards"/);
  assert.match(html, /data-testid="account-scan-scope-grand_class_boards"/);
  assert.match(html, /data-testid="account-scan-advanced-toggle"[^>]*aria-expanded="false"/);

  // Localized Chaldea names, rich field badges, sort-restoration warning, and clean unidentified-tile handling
  assert.match(html, /堤丰·厄斐墨洛斯/);
  assert.doesNotMatch(html, /テュフォン・エフェメロス/);
  assert.match(html, /黑之圣杯/);
  assert.doesNotMatch(html, /黒の聖杯/);
  assert.match(html, /Lv\.120/);
  assert.match(html, /宝具 5/);
  assert.match(html, /技能 10\/10\/10/);
  assert.match(html, /被动 -\/10\/-\/6\/-/);
  assert.match(html, /牵绊 15/);
  assert.match(html, /满破/);
  assert.match(html, /排序未自动恢复/);
  assert.match(html, /data-testid="account-scan-unidentified-summary"/);
  assert.doesNotMatch(html, /servant_tile_r0_c0/);
  assert.match(html, /aria-label="修正 凶骨 的数值"/);
  assert.doesNotMatch(html, /aria-label="[^"]* value"/);

  // Zero internal protocol/engine jargon in visible markup
  assert.doesNotMatch(html, /FGAA_RUN|AccountScan|MaaFramework|白名单导航/);
  assert.doesNotMatch(html, />materials<|>class_boards<|>craft_essences</);
});

// ============================================================================
// C-P1-5: LaplaceVerticalEditor Slim Footer, Unified Env Modal, Skill Picker & Scales
// ============================================================================

test('C-P1-5: LaplaceVerticalEditor unifies 0.90~1.10 & 0%~100% scales, env pill badge, single Ask AI CTA, overflow Chaldea button, and skill CatalogPicker', () => {
  const {
    randomRawToScale,
    randomScaleToRaw,
    thresholdRawToPercent,
    thresholdPercentToRaw,
    getLaplaceEnvBadge,
  } = laplaceEditorMod;
  const { DEFAULT_BATTLE_ENVIRONMENT } = battleSessionMod;

  // Damage roll scale 900..1100 <-> 0.90..1.10
  assert.equal(randomRawToScale(900), 0.9);
  assert.equal(randomRawToScale(1000), 1.0);
  assert.equal(randomRawToScale(1100), 1.1);
  assert.equal(randomRawToScale(500), 0.9);
  assert.equal(randomRawToScale(1500), 1.1);
  assert.equal(randomScaleToRaw(0.9), 900);
  assert.equal(randomScaleToRaw(1.0), 1000);
  assert.equal(randomScaleToRaw(1.1), 1100);
  assert.equal(randomScaleToRaw(0.5), 900);
  assert.equal(randomScaleToRaw(1.8), 1100);

  // Probability threshold 0..1000 <-> 0%..100%
  assert.equal(thresholdRawToPercent(1000), 100);
  assert.equal(thresholdRawToPercent(800), 80);
  assert.equal(thresholdRawToPercent(0), 0);
  assert.equal(thresholdPercentToRaw(100), 1000);
  assert.equal(thresholdPercentToRaw(85), 850);
  assert.equal(thresholdPercentToRaw(0), 0);
  assert.equal(thresholdPercentToRaw(150), 1000);

  // Footer Environment pill badge shows null at defaults, numeric RNG when changed, or dot when toggled
  assert.equal(getLaplaceEnvBadge(DEFAULT_BATTLE_ENVIRONMENT, 3), null);
  assert.equal(getLaplaceEnvBadge({ ...DEFAULT_BATTLE_ENVIRONMENT, random: 1000 }, 3), '1.00');
  assert.equal(getLaplaceEnvBadge({ ...DEFAULT_BATTLE_ENVIRONMENT, random: 1100 }, 3), '1.10');
  assert.equal(
    getLaplaceEnvBadge({ ...DEFAULT_BATTLE_ENVIRONMENT, autoTarget: !DEFAULT_BATTLE_ENVIRONMENT.autoTarget }, 3),
    '•',
  );
  assert.equal(
    getLaplaceEnvBadge(
      { ...DEFAULT_BATTLE_ENVIRONMENT, simulateEnemy: !DEFAULT_BATTLE_ENVIRONMENT.simulateEnemy },
      3,
    ),
    '•',
  );
  assert.equal(getLaplaceEnvBadge(DEFAULT_BATTLE_ENVIRONMENT, 2), '•');

  // Structural verification of LaplaceVerticalEditor
  const src = readFileSync(resolve(fgaaDir, 'laplace/LaplaceVerticalEditor.tsx'), 'utf8');
  // Strictly ONE Ask AI button across the entire editor (toolbar only)
  const askAiMatches = src.match(/laplace-toolbar-ask-ai-btn/g) ?? [];
  assert.equal(askAiMatches.length, 1, 'Expected exactly 1 unified Ask AI button');
  assert.doesNotMatch(src, /laplace-result-ask-ai-btn/);
  // Open in Chaldea App moved into overflow menu
  assert.match(src, /data-testid="laplace-open-chaldea-app-btn"/);
  // Footer Environment pill + unified sheet modal
  assert.match(src, /data-testid="laplace-env-pill-btn"/);
  assert.match(src, /data-testid="laplace-env-modal"/);
  assert.match(src, /mobileVariant="sheet"/);
  // Custom skill picker wired to CatalogPicker(kind="skill")
  assert.match(src, /<LazyCatalogPicker[\s\S]*kind="skill"/);
  assert.match(src, /data-testid="laplace-custom-skill-picker-btn"/);
  // Unified scale copy in zh-CN
  assert.match(laplaceZhCNDict['env.rngLabel'], /0\.90.*1\.10/);
  assert.doesNotMatch(laplaceZhCNDict['env.rngLabel'], /900-1100/);
  assert.match(laplaceZhCNDict['env.thresholdLabel'], /0%.*100%/);
});

// ============================================================================
// C-P1-6: CatalogPicker TraitPickerModal, No Bare ID / Duplicate Preview, Box Sync Prompt
// ============================================================================

test('C-P1-6: CatalogPicker removes bare ID sort, uses TraitPickerModal + Chinese pills, removes duplicate CE preview, and collapses disabled Box filters into sync prompt', () => {
  const { VISIBLE_CATALOG_SORT_KEYS } = catalogPickerMod;
  assert.equal(VISIBLE_CATALOG_SORT_KEYS.includes('id'), false, 'Bare raw id sort must be hidden');
  assert.equal(VISIBLE_CATALOG_SORT_KEYS.includes('collectionNo'), true);

  const src = readFileSync(resolve(fgaaDir, 'CatalogPicker.tsx'), 'utf8');
  assert.match(src, /import \{ TraitPickerModal \} from '\.\/chaldea\/TraitPickerModal'/);
  assert.match(src, /useModalFocusTrap\(\{[\s\S]*?zIndex:\s*1300/);
  assert.doesNotMatch(
    src,
    /zIndex:\s*40/,
    'CatalogPicker must never demote its backdrop to z-40 (reserved for NavigationDrawer)',
  );
  assert.match(src, /<TraitPickerModal[\s\S]*?zIndexClass="z-\[1320\]"/);
  assert.match(src, /data-testid="catalog-trait-pills"/);
  assert.match(src, /data-testid="catalog-open-trait-picker-btn"/);
  assert.match(src, /data-testid="catalog-no-box-prompt"/);
  assert.match(src, /data-testid="catalog-go-sync-box-btn"/);
  assert.doesNotMatch(src, /parseTraitIdsInput/);
  assert.doesNotMatch(src, /fgaa\.catalog\.filter\.traitsPlaceholder/);

  const traitModalSrc = readFileSync(resolve(fgaaDir, 'chaldea/TraitPickerModal.tsx'), 'utf8');
  assert.match(traitModalSrc, /zIndexClass\?:\s*string/);
  assert.match(traitModalSrc, /<ModalDialog[\s\S]*?zIndexClass=\{zIndexClass\}/);
  // Duplicate CE preview row inside advanced filter popover removed (only quick-bar preview toggle remains)
  const previewLabelMatches = src.match(/fgaa\.catalog\.ce\.previewMode/g) ?? [];
  assert.equal(
    previewLabelMatches.length,
    0,
    'Duplicate CE previewMode row in advanced filter popover should be removed',
  );

  // Concise zh-CN picker copy in wiki.ts
  assert.equal(wikiZhCN.wiki.picker.npColor, '宝具颜色');
  assert.equal(wikiZhCN.wiki.picker.includeConditionalNp, '含条件触发开局 NP');
  assert.equal(wikiZhCN.wiki.picker.goSyncBox, '去同步 Box');
});

// ============================================================================
// C-P1-7: ExternalSkillsPanel, CollectionRepoSubscribeModal & WikiLocalizationDrawer
// ============================================================================

test('C-P1-7: ExternalSkillsPanel maps tool IDs to friendly Chinese labels, collapses built-in skills by default, and folds GitHub/local install into More menu', () => {
  const { AI_TOOL_FRIENDLY_LABEL_KEYS, getFriendlyAiToolLabel, ExternalSkillsPanel } =
    externalSkillsMod;

  const t = mxuI18n.default.getFixedT('zh-CN', 'fgaa');
  // Every mapped tool key resolves to a non-empty localized Chinese name distinct from the raw English key
  for (const [toolId, i18nKey] of Object.entries(AI_TOOL_FRIENDLY_LABEL_KEYS)) {
    const label = getFriendlyAiToolLabel(toolId, t);
    assert.ok(label.trim().length > 0, `Tool ${toolId} (${i18nKey}) must resolve to non-empty label`);
    assert.notEqual(label, i18nKey, `Missing i18n key ${i18nKey} for tool ${toolId}`);
    assert.notEqual(label, toolId, `Tool ${toolId} should resolve to friendly label, not raw key`);
  }
  // Unknown tool falls back gracefully to the tool name itself
  assert.equal(getFriendlyAiToolLabel('custom.unknownTool', t), 'custom.unknownTool');

  const html = renderWithI18n(React.createElement(ExternalSkillsPanel));
  // Plaza highlighted; GitHub/local install tucked behind More dropdown; built-in collapsed by default
  assert.match(html, /技能社区广场/);
  assert.match(html, /data-testid="external-skills-more-install-btn"/);
  assert.match(html, /更多安装方式/);
  assert.match(html, /data-testid="external-skills-builtin-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html, /data-testid="external-skills-builtin-list"/);

  // Structural verification of audit modal friendly labels & folded SKILL.md / raw IDs
  const extSrc = readFileSync(resolve(fgaaDir, 'ugc/ExternalSkillsPanel.tsx'), 'utf8');
  assert.match(extSrc, /data-testid="external-skill-audit-tech-details"/);
  assert.match(extSrc, /external-skill-tech-/);
  assert.match(extSrc, /getFriendlyAiToolLabel\(/);
});

test('C-P1-7: CollectionRepoSubscribeModal & WikiLocalizationDrawer fold Git/manifest/ETag details and tuck batch export into Contributor Tools', () => {
  const colSrc = readFileSync(resolve(fgaaDir, 'ugc/CollectionRepoSubscribeModal.tsx'), 'utf8');
  assert.match(colSrc, /data-testid="collection-update-tech-details"/);
  assert.match(colSrc, /data-testid="collection-repo-tech-details"/);
  // First-layer subscribe hint no longer mentions fgaa-collection.json
  assert.doesNotMatch(ugcZhCN.ugc.collections.repoSubscribeHint, /fgaa-collection\.json/);

  const locSrc = readFileSync(
    resolve(fgaaDir, 'chaldea/localization/WikiLocalizationDrawer.tsx'),
    'utf8',
  );
  assert.match(locSrc, /data-testid="wiki-loc-inspect-tech-details"/);
  assert.match(locSrc, /data-testid="wiki-loc-contributor-tools"/);
  assert.match(locSrc, /data-testid="wiki-loc-export-wizard"/);

  // WikiLoc Chinese copy cleaned of ETag 304 / auto_scan / ASR 原始转写 / Token
  assert.equal(wikiLocZhCNDict['quality.asr_raw'], '自动语音转写（未校对）');
  assert.equal(wikiLocZhCNDict['drawer.tab.packs'], '已装汉化包');
  assert.equal(wikiLocZhCNDict['shareModal.buildManual'], '无账号手动复制发帖');
  assert.doesNotMatch(wikiLocZhCNDict['drawer.updateHint'] ?? '', /ETag 304/i);
  assert.doesNotMatch(wikiLocZhCNDict['drawer.subscribeHint'] ?? '', /fgaa-localization-repo\.json/);
  assert.doesNotMatch(wikiLocZhCNDict['drawer.discoveryAutoScan'] ?? '', /auto_scan/i);
});

// ============================================================================
// 5-Locale Parity, Jargon Removal & MXU UI Guidelines Compliance
// ============================================================================

test('Wave 3 C-P1: 5-locale parity across all 6 domains (ai, aiTools, laplace, ugc, wikiLoc, wiki) and MXU UI design guidelines compliance', () => {
  const domainSets: Array<{
    name: string;
    bundles: Array<[string, unknown]>;
  }> = [
    {
      name: 'ai',
      bundles: [
        ['zh-CN', aiZhCN],
        ['zh-TW', aiZhTW],
        ['en-US', aiEnUS],
        ['ja-JP', aiJaJP],
        ['ko-KR', aiKoKR],
      ],
    },
    {
      name: 'aiTools',
      bundles: [
        ['zh-CN', aiToolsZhCN],
        ['zh-TW', aiToolsZhTW],
        ['en-US', aiToolsEnUS],
        ['ja-JP', aiToolsJaJP],
        ['ko-KR', aiToolsKoKR],
      ],
    },
    {
      name: 'laplace',
      bundles: [
        ['zh-CN', laplaceZhCNDict],
        ['zh-TW', laplaceZhTWDict],
        ['en-US', laplaceEnUSDict],
        ['ja-JP', laplaceJaJPDict],
        ['ko-KR', laplaceKoKRDict],
      ],
    },
    {
      name: 'ugc',
      bundles: [
        ['zh-CN', ugcZhCN],
        ['zh-TW', ugcZhTW],
        ['en-US', ugcEnUS],
        ['ja-JP', ugcJaJP],
        ['ko-KR', ugcKoKR],
      ],
    },
    {
      name: 'wikiLoc',
      bundles: [
        ['zh-CN', wikiLocZhCN],
        ['zh-TW', wikiLocZhTW],
        ['en-US', wikiLocEnUS],
        ['ja-JP', wikiLocJaJP],
        ['ko-KR', wikiLocKoKR],
      ],
    },
    {
      name: 'wiki',
      bundles: [
        ['zh-CN', wikiZhCN],
        ['zh-TW', wikiZhTW],
        ['en-US', wikiEnUS],
        ['ja-JP', wikiJaJP],
        ['ko-KR', wikiKoKR],
      ],
    },
  ];

  for (const domain of domainSets) {
    const baseKeys = [...collectLeafKeys(domain.bundles[0][1]).keys()].sort();
    for (const [locale, bundle] of domain.bundles) {
      const leafMap = collectLeafKeys(bundle);
      assert.deepEqual(
        [...leafMap.keys()].sort(),
        baseKeys,
        `${domain.name} (${locale}) must match zh-CN key set exactly`,
      );
      for (const [k, v] of leafMap.entries()) {
        assert.ok(v.trim().length > 0, `${domain.name} (${locale}) key "${k}" must be non-empty`);
      }
    }
  }

  // Verify no residual zh-CN banned jargon in ai.ts
  const zhAiValues = [...collectLeafKeys(aiZhCN).values()].join('\n');
  for (const banned of [
    '沙盒差异工作区',
    '思考过程（reasoning）',
    '不重放已完成写操作',
    'FGAA_RUN 只读滚动扫描',
    'AccountScan 任务',
    'MaaFramework 工作流',
    '白名单导航',
  ]) {
    assert.equal(zhAiValues.includes(banned), false, `zh-CN ai.ts must not contain "${banned}"`);
  }

  // MXU theme token & modal discipline across all 12 modified TSX files
  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  const modifiedTsx = [
    'ai/AiAssistantPage.tsx',
    'ai/SandboxWorkspacePanel.tsx',
    'ai/SkillProgressCard.tsx',
    'ai/PostRunRecalcBanner.tsx',
    'ai/AccountScanReviewCard.tsx',
    'ugc/UgcPlazaModal.tsx',
    'ugc/VerificationBadge.tsx',
    'ugc/ExternalSkillsPanel.tsx',
    'ugc/CollectionRepoSubscribeModal.tsx',
    'chaldea/localization/WikiLocalizationDrawer.tsx',
    'laplace/LaplaceVerticalEditor.tsx',
    'CatalogPicker.tsx',
    'chaldea/TraitPickerModal.tsx',
  ];
  for (const rel of modifiedTsx) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.doesNotMatch(src, forbiddenColorPattern, `${rel} must use MXU theme variables`);
    // Every modal backdrop must go through ModalDialog / ModalPortal / ConfigSubpage
    assert.doesNotMatch(
      src,
      /className="[^"]*\bfixed\s+inset-0\b/,
      `${rel} must not render bare fixed inset-0 overlays without ModalPortal`,
    );
  }
});
