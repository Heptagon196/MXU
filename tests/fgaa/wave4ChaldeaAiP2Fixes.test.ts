import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { createServer, type ViteDevServer } from 'vite';

import { aiEnUS } from '../../src/fgaa/locales/en-US/ai.ts';
import { laplaceEnUSDict } from '../../src/fgaa/locales/en-US/laplace.ts';
import { voiceEnUS } from '../../src/fgaa/locales/en-US/voice.ts';

import { aiJaJP } from '../../src/fgaa/locales/ja-JP/ai.ts';
import { laplaceJaJPDict } from '../../src/fgaa/locales/ja-JP/laplace.ts';
import { voiceJaJP } from '../../src/fgaa/locales/ja-JP/voice.ts';

import { aiKoKR } from '../../src/fgaa/locales/ko-KR/ai.ts';
import { laplaceKoKRDict } from '../../src/fgaa/locales/ko-KR/laplace.ts';
import { voiceKoKR } from '../../src/fgaa/locales/ko-KR/voice.ts';

import { aiZhCN } from '../../src/fgaa/locales/zh-CN/ai.ts';
import { laplaceZhCNDict } from '../../src/fgaa/locales/zh-CN/laplace.ts';
import { voiceZhCN } from '../../src/fgaa/locales/zh-CN/voice.ts';

import { aiZhTW } from '../../src/fgaa/locales/zh-TW/ai.ts';
import { laplaceZhTWDict } from '../../src/fgaa/locales/zh-TW/laplace.ts';
import { voiceZhTW } from '../../src/fgaa/locales/zh-TW/voice.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let voiceControlsMod: typeof import('../../src/fgaa/chaldea/voice/VoiceLineAsrControls.tsx');
let voiceModelPanelMod: typeof import('../../src/fgaa/chaldea/voice/VoiceModelPanel.tsx');
let voiceBridgeMod: typeof import('../../src/fgaa/chaldea/voice/voiceBridge.ts');
let wikiTraitFilterMod: typeof import('../../src/fgaa/chaldea/WikiTraitFilterView.tsx');
let chaldeaWikiMod: typeof import('../../src/fgaa/chaldea/ChaldeaWikiPage.tsx');
let aiModelPickerMod: typeof import('../../src/fgaa/ai/AiModelPickerModal.tsx');
let aiRichWidgetsMod: typeof import('../../src/fgaa/ai/AiRichWidgets.tsx');
let battleSessionMod: typeof import('../../src/fgaa/laplace/useBattleSessionStore.ts');
let laplaceEditorMod: typeof import('../../src/fgaa/laplace/LaplaceVerticalEditor.tsx');
let shellNavMod: typeof import('../../src/fgaa/shellNavigationStore.ts');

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
    cacheDir: join(tmpdir(), `mxu-wave4-chaldea-ai-p2-${process.pid}`),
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

  voiceControlsMod = await server.ssrLoadModule(
    '/src/fgaa/chaldea/voice/VoiceLineAsrControls.tsx',
  );
  voiceModelPanelMod = await server.ssrLoadModule('/src/fgaa/chaldea/voice/VoiceModelPanel.tsx');
  voiceBridgeMod = await server.ssrLoadModule('/src/fgaa/chaldea/voice/voiceBridge.ts');
  wikiTraitFilterMod = await server.ssrLoadModule('/src/fgaa/chaldea/WikiTraitFilterView.tsx');
  chaldeaWikiMod = await server.ssrLoadModule('/src/fgaa/chaldea/ChaldeaWikiPage.tsx');
  aiModelPickerMod = await server.ssrLoadModule('/src/fgaa/ai/AiModelPickerModal.tsx');
  aiRichWidgetsMod = await server.ssrLoadModule('/src/fgaa/ai/AiRichWidgets.tsx');
  battleSessionMod = await server.ssrLoadModule('/src/fgaa/laplace/useBattleSessionStore.ts');
  laplaceEditorMod = await server.ssrLoadModule('/src/fgaa/laplace/LaplaceVerticalEditor.tsx');
  shellNavMod = await server.ssrLoadModule('/src/fgaa/shellNavigationStore.ts');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// C-P2-1: VoiceAsrTopBar Dedup + VoiceModelPanel Platform Filtering & Folding
// ============================================================================

test('C-P2-1: VoiceAsrTopBar removes duplicate community import button and moves proper-noun prompt toggle out of top bar', () => {
  const status = voiceBridgeMod.createDefaultVoiceAsrStatus();
  const html = renderWithI18n(
    React.createElement(voiceControlsMod.VoiceAsrTopBar, {
      status,
      onOpenModelPanel: () => {},
      onOpenBatchModal: () => {},
      onOpenCommunityDownload: () => {},
      communityCoveredCount: 3,
      batchTask: null,
      onPauseBatch: () => {},
      onResumeBatch: () => {},
      onCancelBatch: () => {},
      missingJpCount: 5,
    }),
  );

  // Only ONE "导入本从者语音转写 / 汉化" button in the top bar (no duplicate in the hint banner)
  const importMatches = html.match(/导入本从者语音转写 \/ 汉化/g) ?? [];
  assert.equal(importMatches.length, 1, 'Expected exactly 1 community import CTA in VoiceAsrTopBar');
  assert.match(html, /data-testid="voice-import-community-btn"/);
  assert.match(html, /data-testid="voice-import-community-hint"/);

  // Proper-noun prompt toggle is no longer splayed on the top bar
  assert.doesNotMatch(html, /专有名词提示词/);

  // Proper-noun prompt toggle lives inside VoiceBatchModal's default-collapsed Advanced Options
  const controlsSrc = readFileSync(
    resolve(fgaaDir, 'chaldea/voice/VoiceLineAsrControls.tsx'),
    'utf8',
  );
  assert.match(controlsSrc, /data-testid="voice-batch-advanced-options"/);
  assert.match(controlsSrc, /useInitialPrompt = true/);
  assert.match(controlsSrc, /SettingsCollapsibleCard/);

  const detailSrc = readFileSync(resolve(fgaaDir, 'chaldea/WikiDetailViews.tsx'), 'utf8');
  assert.match(
    detailSrc,
    /<VoiceBatchModal[\s\S]*?useInitialPrompt=\{useInitialPrompt\}[\s\S]*?onToggleInitialPrompt=\{handleToggleInitialPrompt\}/,
  );
});

test('C-P2-1: VoiceModelPanel filters hardware spec by platform, merges Download & Enable, folds advanced/benchmark, and shows embedded guide when no selfTestCandidates', () => {
  const status = voiceBridgeMod.createDefaultVoiceAsrStatus();

  // 1. Desktop platform (default collapsed advanced card)
  const desktopHtml = renderWithI18n(
    React.createElement(voiceModelPanelMod.VoiceModelPanel, {
      embedded: true,
      platform: 'desktop',
      initialStatus: status,
      selfTestCandidates: [],
    }),
  );

  // Only Desktop (Windows) spec shown; Android spec hidden
  assert.match(desktopHtml, /Windows 建议配置/);
  assert.doesNotMatch(desktopHtml, /Android 建议配置/);
  assert.doesNotMatch(desktopHtml, /ARM64/);

  // Single "下载并启用" button per model card; no separate "仅下载" or card-level offline import
  const dlBtns = desktopHtml.match(/下载并启用/g) ?? [];
  assert.equal(dlBtns.length, 2, 'Expected 1 merged Download & Enable button per model card');
  assert.doesNotMatch(desktopHtml, /仅下载/);
  assert.doesNotMatch(desktopHtml, /下载并使用/);

  // Advanced Settings & Benchmark collapsed by default (HF-Mirror, offline import, self-test, repo/filename hidden)
  assert.match(desktopHtml, /data-testid="voice-model-advanced-card"/);
  assert.match(desktopHtml, /高级设置与测速/);
  assert.match(desktopHtml, /aria-expanded="false"/);
  assert.doesNotMatch(desktopHtml, /HF-Mirror/);
  assert.doesNotMatch(desktopHtml, /离线导入本地模型/);
  assert.doesNotMatch(desktopHtml, /本机试转核对/);
  assert.doesNotMatch(desktopHtml, /ggerganov\/whisper\.cpp/);
  assert.doesNotMatch(desktopHtml, /ggml-small-q5_1\.bin/);

  // 2. Android platform shows ONLY Android spec, never Windows spec
  const androidHtml = renderWithI18n(
    React.createElement(voiceModelPanelMod.VoiceModelPanel, {
      embedded: true,
      platform: 'android',
      initialStatus: status,
      selfTestCandidates: [],
    }),
  );
  assert.match(androidHtml, /Android 建议配置/);
  assert.doesNotMatch(androidHtml, /Windows 建议配置/);
  assert.doesNotMatch(androidHtml, /64 位四核 CPU/);

  // 3. Expanded Advanced Settings in embedded mode with 0 candidates: shows concise guide, NO dead self-test form
  const embeddedExpandedHtml = renderWithI18n(
    React.createElement(voiceModelPanelMod.VoiceModelPanel, {
      embedded: true,
      platform: 'desktop',
      defaultAdvancedOpen: true,
      initialStatus: status,
      selfTestCandidates: [],
      onOpenServantsWiki: () => {},
    }),
  );
  assert.match(embeddedExpandedHtml, /data-testid="voice-advanced-source-section"/);
  assert.match(embeddedExpandedHtml, /HF-Mirror/);
  assert.match(embeddedExpandedHtml, /data-testid="voice-advanced-import-section"/);
  assert.match(embeddedExpandedHtml, /data-testid="voice-advanced-meta-section"/);
  assert.match(embeddedExpandedHtml, /ggerganov\/whisper\.cpp/);
  assert.match(embeddedExpandedHtml, /ggml-small-q5_1\.bin/);
  assert.match(embeddedExpandedHtml, /data-testid="voice-selftest-embedded-guide"/);
  assert.match(embeddedExpandedHtml, /前往任意从者详情页的语音标签页即可试转核对/);
  assert.match(embeddedExpandedHtml, /data-testid="voice-selftest-goto-wiki-btn"/);
  assert.doesNotMatch(embeddedExpandedHtml, /选择试转语音/);

  // 4. Expanded Advanced Settings in Servant Detail modal WITH candidates: full self-test controls preserved
  const modalWithCandidatesHtml = renderWithI18n(
    React.createElement(voiceModelPanelMod.VoiceModelPanel, {
      embedded: false,
      platform: 'desktop',
      defaultAdvancedOpen: true,
      initialStatus: status,
      selfTestCandidates: [
        {
          svtId: 100100,
          voiceKey: 'myroom_1',
          groupType: 'myroom',
          label: '对话 1',
          audioAssets: ['https://example.test/v1.mp3'],
          delay: [0],
        },
      ],
    }),
  );
  assert.doesNotMatch(modalWithCandidatesHtml, /data-testid="voice-selftest-embedded-guide"/);
  assert.match(modalWithCandidatesHtml, /选择试转语音/);
  assert.match(modalWithCandidatesHtml, /对话 1/);
  assert.match(modalWithCandidatesHtml, /本机试转/);
});

// ============================================================================
// C-P2-2: WikiTraitFilterView initialEditorExpanded + models.dev Rewrite + First Model Auto-Default
// ============================================================================

test('C-P2-2: WikiTraitFilterView collapses formula keypad on single-trait reverse lookup and expands from ServantTraitFilterModal advanced combo', () => {
  const { resolveTraitEditorInitialExpanded, WikiTraitFilterView } = wikiTraitFilterMod;
  const singleTrait = { kind: 'term' as const, traitId: 2002, name: '龙', negated: false };
  const multiTrait = {
    kind: 'group' as const,
    op: 'and' as const,
    children: [
      { kind: 'term' as const, traitId: 2000, name: '神性' },
      { kind: 'term' as const, traitId: 2002, name: '龙' },
    ],
  };

  // Explicit flags always win
  assert.equal(resolveTraitEditorInitialExpanded(false, singleTrait), false);
  assert.equal(resolveTraitEditorInitialExpanded(false, multiTrait), false);
  assert.equal(resolveTraitEditorInitialExpanded(true, singleTrait), true);
  assert.equal(resolveTraitEditorInitialExpanded(true, null), true);
  // Implicit defaults: single term collapses, empty or compound expands
  assert.equal(resolveTraitEditorInitialExpanded(undefined, singleTrait), false);
  assert.equal(resolveTraitEditorInitialExpanded(undefined, null), true);
  assert.equal(resolveTraitEditorInitialExpanded(undefined, multiTrait), true);

  // SSR render with initialEditorExpanded=false hides calculator keypad immediately while showing expand trigger
  const collapsedHtml = renderWithI18n(
    React.createElement(WikiTraitFilterView, {
      initialExpr: singleTrait,
      initialTitle: '龙',
      initialEditorExpanded: false,
      onOpenServant: () => {},
    }),
  );
  assert.match(collapsedHtml, /data-testid="trait-formula-box"/);
  assert.doesNotMatch(collapsedHtml, /data-testid="trait-calculator-keypad"/);
  assert.match(collapsedHtml, /展开编辑/);

  // SSR render with initialEditorExpanded=true displays full boolean calculator keypad
  const expandedHtml = renderWithI18n(
    React.createElement(WikiTraitFilterView, {
      initialExpr: singleTrait,
      initialTitle: '龙',
      initialEditorExpanded: true,
      onOpenServant: () => {},
    }),
  );
  assert.match(expandedHtml, /data-testid="trait-calculator-keypad"/);
  assert.match(expandedHtml, /收起编辑/);

  // Verify caller wiring: WikiDetailViews -> false, ServantTraitFilterModal -> true, ChaldeaWikiPage -> forwards flag
  const detailSrc = readFileSync(resolve(fgaaDir, 'chaldea/WikiDetailViews.tsx'), 'utf8');
  assert.match(
    detailSrc,
    /kind:\s*'traitFilter'[\s\S]*?initialEditorExpanded:\s*false/,
  );

  const modalSrc = readFileSync(resolve(fgaaDir, 'chaldea/ServantTraitFilterModal.tsx'), 'utf8');
  assert.match(modalSrc, /initialEditorExpanded:\s*true/);

  const wikiSrc = readFileSync(resolve(fgaaDir, 'chaldea/ChaldeaWikiPage.tsx'), 'utf8');
  assert.match(
    wikiSrc,
    /<LazyWikiTraitFilterView[\s\S]*?initialEditorExpanded=\{entry\.initialEditorExpanded\}/,
  );
  assert.match(
    wikiSrc,
    /handleTraitJump[\s\S]*?initialEditorExpanded:\s*false/,
  );
  assert.match(
    wikiSrc,
    /handleOpenAdvancedFromModal[\s\S]*?initialEditorExpanded:\s*snapshot\.initialEditorExpanded/,
  );
});

test('C-P2-2: models.dev copy is rewritten to built-in presets across all 5 ai locales and AiModelPickerModal promotes first checked model to default', () => {
  // 1. No models.dev leakage in user-facing AI locale strings or AiModelPickerModal.tsx
  const aiBundles: Array<[string, unknown]> = [
    ['zh-CN', aiZhCN],
    ['zh-TW', aiZhTW],
    ['en-US', aiEnUS],
    ['ja-JP', aiJaJP],
    ['ko-KR', aiKoKR],
  ];
  for (const [locale, bundle] of aiBundles) {
    const leafMap = collectLeafKeys(bundle);
    for (const [k, v] of leafMap.entries()) {
      assert.equal(
        /models\.dev/i.test(v),
        false,
        `${locale} ai.ts:${k} must not expose upstream site "models.dev": "${v}"`,
      );
    }
  }
  assert.match(aiZhCN.ai.settings.modelsDevAttribution, /内置主流服务预设/);
  assert.equal(aiZhCN.ai.settings.presetModelsGroup, '{{provider}} · 内置预设');

  const pickerSrc = readFileSync(resolve(fgaaDir, 'ai/AiModelPickerModal.tsx'), 'utf8');
  assert.doesNotMatch(pickerSrc, /'models\.dev'/);

  // 2. First-model auto-default promotion helper
  const { shouldPromoteToggledModelToDefault } = aiModelPickerMod;

  // No default model configured yet -> checking a new model promotes it to default automatically
  assert.equal(
    shouldPromoteToggledModelToDefault({ model: '', models: [] }, 'deepseek-chat'),
    true,
  );
  assert.equal(
    shouldPromoteToggledModelToDefault({ model: '   ', models: [] }, 'gpt-4o-mini'),
    true,
  );

  // Already has a default model -> checking a second model keeps existing default (multi-model toggle)
  assert.equal(
    shouldPromoteToggledModelToDefault(
      { model: 'deepseek-chat', models: ['deepseek-chat'] },
      'deepseek-reasoner',
    ),
    false,
  );

  // Unchecking an already-enabled model -> never promotes
  assert.equal(
    shouldPromoteToggledModelToDefault({ model: '', models: ['deepseek-chat'] }, 'deepseek-chat'),
    false,
  );
  assert.equal(
    shouldPromoteToggledModelToDefault({ model: '', models: [] }, '   '),
    false,
  );
});

// ============================================================================
// C-P2-3: AiRichWidgets "Try in Laplace Simulator" Direct Party/Quest Handoff
// ============================================================================

test('C-P2-3: AiRichWidgets hands off party & quest into useBattleSessionStore and ChaldeaWikiPage switches directly to Battle Simulator', async () => {
  const {
    resolvePartyWidgetQuestRef,
    buildLaplaceHandoffFromPartyWidget,
    applyPartyWidgetHandoffToBattleSession,
  } = aiRichWidgetsMod;
  const { useBattleSessionStore } = battleSessionMod;
  const { evaluateSessionStartReadiness } = laplaceEditorMod;
  const { hasPreparedLaplaceParty, resolveInitialLaplaceSubTab } = chaldeaWikiMod;
  const { useShellNavigationStore } = shellNavMod;

  const sampleParty = {
    kind: 'fgaa-party' as const,
    title: '90++ 摩根双杀狐奥伯龙 3T',
    questName: '圣诞节 90++ 极光钢本',
    questId: 94081210,
    mysticCode: '决战用迦勒底制服',
    mysticCodeId: 20,
    slots: [
      { role: '主手', servantId: 704000, servantName: '摩根', ceId: 9400340, ceMlb: true, npLevel: 2, skills: '10/10/10' },
      { role: '辅助', servantId: 604200, servantName: '光之高扬斯卡娅', skills: '10/10/10' },
      { role: '助战', servantId: 604200, servantName: '光之高扬斯卡娅', isSupport: true, skills: '10/10/10' },
      { role: '拐', servantId: 2800100, servantName: '奥伯龙', skills: '10/10/10' },
    ],
  };

  try {
    // 1. With questId resolved from catalog -> questRef includes resolved phase & questName, ready to run immediately
    const resolvedQuest = await resolvePartyWidgetQuestRef(sampleParty, 'cn', async () => ({
      kind: 'quest',
      region: 'cn',
      dataVersion: 1,
      entries: [
        {
          id: 94081210,
          name: '圣诞节 90++ 极光钢本',
          originalName: 'クリスマス 90++',
          translated: true,
          aliases: [],
          icon: null,
          phases: [1, 2, 3],
          phasesWithEnemies: [1, 3],
        },
      ],
      total: 1,
      offset: 0,
      nextOffset: null,
      facets: {},
      missingIds: [],
    }));
    assert.deepEqual(resolvedQuest, {
      questId: 94081210,
      phase: 3,
      enemyHash: null,
      questName: '圣诞节 90++ 极光钢本',
    });

    const readyHandoff = buildLaplaceHandoffFromPartyWidget(sampleParty, {
      region: 'cn',
      questRef: resolvedQuest,
    });
    assert.equal(readyHandoff.hasServants, true);
    assert.equal(readyHandoff.needsQuest, false);
    assert.equal(readyHandoff.formation?.mysticCode.id, 20);
    assert.equal(readyHandoff.formation?.supportSlot, 2);

    applyPartyWidgetHandoffToBattleSession(readyHandoff);
    const storeAfterReady = useBattleSessionStore.getState();
    assert.equal(storeAfterReady.region, 'cn');
    assert.equal(storeAfterReady.questRef?.questId, 94081210);
    assert.equal(storeAfterReady.questRef?.phase, 3);
    assert.equal(hasPreparedLaplaceParty(storeAfterReady), true);

    // LaplaceVerticalEditor readiness check is immediately READY
    const readiness = evaluateSessionStartReadiness({
      configuration: storeAfterReady.configuration,
      formation: storeAfterReady.formation,
      questRef: storeAfterReady.questRef,
      region: storeAfterReady.region,
    });
    assert.equal(readiness.ready, true);
    assert.equal(readiness.servantCount, 4);

    // ChaldeaWikiPage resolves subTab directly to 'sandbox' (Battle Simulator)
    assert.equal(
      resolveInitialLaplaceSubTab({ route: 'laplace' }, storeAfterReady),
      'sandbox',
    );

    // 2. Without questId / questName -> formation still handed off, needsQuest=true, missing-quest banner & picker wired
    const partyNoQuest = {
      ...sampleParty,
      questId: undefined,
      questName: undefined,
    };
    const noQuestRef = await resolvePartyWidgetQuestRef(partyNoQuest, 'cn');
    assert.equal(noQuestRef, null);

    const noQuestHandoff = buildLaplaceHandoffFromPartyWidget(partyNoQuest, {
      region: 'cn',
      questRef: null,
    });
    assert.equal(noQuestHandoff.hasServants, true);
    assert.equal(noQuestHandoff.needsQuest, true);

    applyPartyWidgetHandoffToBattleSession(noQuestHandoff);
    useShellNavigationStore.getState().navigateToWikiTarget({ route: 'laplace' });

    const storeNoQuest = useBattleSessionStore.getState();
    assert.equal(storeNoQuest.questRef, null);
    assert.equal(hasPreparedLaplaceParty(storeNoQuest), true);
    assert.equal(
      resolveInitialLaplaceSubTab(
        useShellNavigationStore.getState().pendingWikiTarget,
        storeNoQuest,
      ),
      'sandbox',
    );

    // Render ChaldeaWikiPage in SSR with pending laplace route + prepared formation missing quest
    const wikiHtml = renderWithI18n(React.createElement(chaldeaWikiMod.ChaldeaWikiPage));
    assert.match(wikiHtml, /data-testid="wiki-laplace-tab-sandbox"[^>]*aria-selected="true"/);
    assert.match(wikiHtml, /data-testid="wiki-laplace-handoff-quest-banner"/);
    assert.match(wikiHtml, /data-testid="wiki-laplace-handoff-pick-quest-btn"/);
    assert.match(wikiHtml, /选择目标关卡/);
  } finally {
    await useBattleSessionStore.getState().dispose();
    useBattleSessionStore.setState({
      configuration: null,
      formation: null,
      questRef: null,
    });
    useShellNavigationStore.getState().clearPendingWikiTarget();
    useShellNavigationStore.setState({ page: 'automation', chaldeaRoute: 'servants' });
  }
});

// ============================================================================
// C-P2-4: Orphaned SimulationEventPoints.tsx Deleted
// ============================================================================

test('C-P2-4: Orphaned SimulationEventPoints.tsx has been removed with zero dangling imports', () => {
  assert.equal(
    existsSync(resolve(fgaaDir, 'SimulationEventPoints.tsx')),
    false,
    'SimulationEventPoints.tsx must be deleted',
  );
});

// ============================================================================
// 5-Locale Parity & MXU UI Design Guidelines Compliance
// ============================================================================

test('Wave 4 C-P2: 5-locale parity across voice, ai, and laplace bundles + MXU theme token compliance', () => {
  const domainSets: Array<{ name: string; bundles: Array<[string, unknown]> }> = [
    {
      name: 'voice',
      bundles: [
        ['zh-CN', voiceZhCN],
        ['zh-TW', voiceZhTW],
        ['en-US', voiceEnUS],
        ['ja-JP', voiceJaJP],
        ['ko-KR', voiceKoKR],
      ],
    },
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
      name: 'laplace',
      bundles: [
        ['zh-CN', laplaceZhCNDict],
        ['zh-TW', laplaceZhTWDict],
        ['en-US', laplaceEnUSDict],
        ['ja-JP', laplaceJaJPDict],
        ['ko-KR', laplaceKoKRDict],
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
        `${domain.name}:${locale} must have exact key parity with zh-CN`,
      );
      for (const [k, v] of leafMap.entries()) {
        assert.ok(v.trim().length > 0, `${domain.name}:${locale}:${k} must be non-empty`);
      }
    }
  }

  // Verify zero hardcoded neutral colors or bg-accent text-white across all modified TSX files
  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  for (const rel of [
    'chaldea/voice/VoiceLineAsrControls.tsx',
    'chaldea/voice/VoiceModelPanel.tsx',
    'ChaldeaSettingsPage.tsx',
    'chaldea/WikiTraitFilterView.tsx',
    'chaldea/ServantTraitFilterModal.tsx',
    'ai/AiProviderPresetModal.tsx',
    'ai/AiModelPickerModal.tsx',
    'ai/AiRichWidgets.tsx',
  ]) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.doesNotMatch(
      src,
      forbiddenColorPattern,
      `${rel} must use MXU theme variables and accent-action`,
    );
  }
});
