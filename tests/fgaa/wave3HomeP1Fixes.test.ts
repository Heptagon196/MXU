import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import { createServer, type ViteDevServer } from 'vite';
import type { TFunction } from 'i18next';
import type { ProjectInterface, SelectedTask } from '../../src/types/interface';
import {
  START_GAME_PACKAGE_LABEL_KEYS,
  createFgaInterface,
  startGamePackagesByServer,
  taskOptionKey,
} from '../../src/fgaa/taskInterface';
import { buildTaskSearchIndex, searchTasks } from '../../src/utils/taskSearch';
import { emptyFormation } from '../../src/fgaa/formation';
import { emptyExtendedSupportCriteria } from '../../src/fgaa/partyEditorConfig';
import { InMemoryTelemetryAdapter } from '../../src/fgaa/telemetry/telemetryBridge';
import { TelemetryStore } from '../../src/fgaa/telemetry/telemetryStore';
import type { StressReport } from '../../src/fgaa/stress/types';
import { coreUiZhCN } from '../../src/fgaa/locales/zh-CN/coreUi';
import { coreUiZhTW } from '../../src/fgaa/locales/zh-TW/coreUi';
import { coreUiEnUS } from '../../src/fgaa/locales/en-US/coreUi';
import { coreUiJaJP } from '../../src/fgaa/locales/ja-JP/coreUi';
import { coreUiKoKR } from '../../src/fgaa/locales/ko-KR/coreUi';
import { updatesZhCN } from '../../src/fgaa/locales/zh-CN/updates';
import { updatesZhTW } from '../../src/fgaa/locales/zh-TW/updates';
import { updatesEnUS } from '../../src/fgaa/locales/en-US/updates';
import { updatesJaJP } from '../../src/fgaa/locales/ja-JP/updates';
import { updatesKoKR } from '../../src/fgaa/locales/ko-KR/updates';
import { stressTestZhCNDict } from '../../src/fgaa/locales/zh-CN/stressTest';
import { stressTestZhTWDict } from '../../src/fgaa/locales/zh-TW/stressTest';
import { stressTestEnUSDict } from '../../src/fgaa/locales/en-US/stressTest';
import { stressTestJaJPDict } from '../../src/fgaa/locales/ja-JP/stressTest';
import { stressTestKoKRDict } from '../../src/fgaa/locales/ko-KR/stressTest';
import { telemetryZhCNDict } from '../../src/fgaa/locales/zh-CN/telemetry';
import { telemetryZhTWDict } from '../../src/fgaa/locales/zh-TW/telemetry';
import { telemetryEnUSDict } from '../../src/fgaa/locales/en-US/telemetry';
import { telemetryJaJPDict } from '../../src/fgaa/locales/ja-JP/telemetry';
import { telemetryKoKRDict } from '../../src/fgaa/locales/ko-KR/telemetry';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const repoRoot = resolve(mxuRoot, '../..');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let battleStoreMod: typeof import('../../src/fgaa/battleStore.ts');
let bgUpdateStoreMod: typeof import('../../src/fgaa/updates/backgroundUpdateStore.ts');
let androidServerStoreMod: typeof import('../../src/stores/androidServerStore.ts');
let battleLauncherMod: typeof import('../../src/fgaa/BattleLauncher.tsx');
let questLauncherMod: typeof import('../../src/fgaa/QuestLauncher.tsx');
let otherLauncherMod: typeof import('../../src/fgaa/OtherLauncher.tsx');
let bgUpdateModalMod: typeof import('../../src/fgaa/updates/BackgroundUpdateCenterModal.tsx');
let stressTestPanelMod: typeof import('../../src/fgaa/StressTestPanel.tsx');
let liquidityBarMod: typeof import('../../src/fgaa/telemetry/SupportLiquidityBar.tsx');
let paretoModalMod: typeof import('../../src/fgaa/telemetry/ParetoComparisonModal.tsx');
let zhT: TFunction<'fgaa'>;

function renderWithProviders(node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n: mxuI18n.default },
      React.createElement(TooltipProvider, null, node),
    ),
  );
}

before(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
  });
  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave3-home-p1-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    ssr: { noExternal: ['zustand'] },
    plugins: [
      {
        name: 'ssr-zustand-and-portal',
        transform(code, id) {
          const normalizedId = id.replace(/\\/g, '/');
          if (normalizedId.includes('/zustand/esm/react.mjs')) {
            return code.replace('api.getInitialState()', 'api.getState()');
          }
          if (normalizedId.endsWith('/src/components/ui/Modal.tsx')) {
            return code.replace(
              /if\s*\(\s*typeof document === ['"]undefined['"]\s*\)\s*return null;/,
              "if (typeof document === 'undefined') return children;",
            );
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
  zhT = mxuI18n.default.getFixedT('zh-CN', 'fgaa') as TFunction<'fgaa'>;

  battleStoreMod = await server.ssrLoadModule('/src/fgaa/battleStore.ts');
  bgUpdateStoreMod = await server.ssrLoadModule('/src/fgaa/updates/backgroundUpdateStore.ts');
  androidServerStoreMod = await server.ssrLoadModule('/src/stores/androidServerStore.ts');
  battleLauncherMod = await server.ssrLoadModule('/src/fgaa/BattleLauncher.tsx');
  questLauncherMod = await server.ssrLoadModule('/src/fgaa/QuestLauncher.tsx');
  otherLauncherMod = await server.ssrLoadModule('/src/fgaa/OtherLauncher.tsx');
  bgUpdateModalMod = await server.ssrLoadModule(
    '/src/fgaa/updates/BackgroundUpdateCenterModal.tsx',
  );
  stressTestPanelMod = await server.ssrLoadModule('/src/fgaa/StressTestPanel.tsx');
  liquidityBarMod = await server.ssrLoadModule('/src/fgaa/telemetry/SupportLiquidityBar.tsx');
  paretoModalMod = await server.ssrLoadModule('/src/fgaa/telemetry/ParetoComparisonModal.tsx');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// H-P1-1: BattleLauncher & QuestLauncher ordering, presets, collapsible options & questKey tooltip
// ============================================================================

test('H-P1-1: BattleLauncher puts refill resource before count, adds quick presets, collapses secondary options with badge, and moves questKey to tooltip', () => {
  battleStoreMod.useBattleStore.setState({
    library: {
      version: 1,
      entries: [
        {
          id: 'cfg-1',
          data: {
            autoskill_name: '冬木刷本',
            autoskill_cmd: 'a1',
            battle_config_server: 'Cn',
            fgaa_chaldea: {
              version: 1,
              region: 'cn',
              dataVersion: 1,
              quest: { id: 93000002, phase: 3 },
            },
          },
        },
      ],
    },
    loading: false,
    blocked: false,
  });

  // 1. Default (none refill, unlimited runs, no secondary options)
  const defaultTask: SelectedTask = {
    id: 'b-1',
    taskName: 'FGAA.Battle',
    enabled: true,
    expanded: true,
    optionValues: {
      [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'cfg-1' },
    },
  };
  const defaultHtml = renderWithProviders(
    React.createElement(battleLauncherMod.BattleLauncher, {
      instanceId: 'inst-1',
      task: defaultTask,
      disabled: false,
    }),
  );
  // Resource capsules include "none" (不补充) and hide refill count stepper while none
  assert.match(defaultHtml, /data-testid="battle-refill-resource-none"[^>]*aria-pressed="true"/);
  assert.match(defaultHtml, /不补充/);
  assert.doesNotMatch(defaultHtml, /data-testid="battle-refill-count-section"/);
  // Run limit presets: 不限 / 3 / 10 / 30
  assert.match(defaultHtml, /data-testid="battle-runs-preset-unlimited"[^>]*aria-pressed="true"/);
  assert.match(defaultHtml, /data-testid="battle-runs-preset-3"/);
  assert.match(defaultHtml, /data-testid="battle-runs-preset-10"/);
  assert.match(defaultHtml, /data-testid="battle-runs-preset-30"/);
  // Secondary options collapsed by default without active count badge
  assert.match(defaultHtml, /data-testid="battle-more-options-toggle"[^>]*aria-expanded="false"/);
  assert.match(defaultHtml, /更多停止与定位选项/);
  assert.doesNotMatch(defaultHtml, /data-testid="battle-more-options-badge"/);
  assert.doesNotMatch(defaultHtml, /data-testid="battle-more-options-panel"/);

  // 2. With apple selected + 2 secondary options enabled + expanded more options
  const activeTask: SelectedTask = {
    id: 'b-2',
    taskName: 'FGAA.Battle',
    enabled: true,
    expanded: true,
    optionValues: {
      [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'cfg-1' },
      [taskOptionKey('Battle', 'refill_resource')]: { type: 'select', caseName: 'Gold' },
      [taskOptionKey('Battle', 'refill_count')]: { type: 'input', values: { value: '5' } },
      [taskOptionKey('Battle', 'should_limit_runs')]: { type: 'switch', value: true },
      [taskOptionKey('Battle', 'limit_runs')]: { type: 'input', values: { value: '10' } },
      [taskOptionKey('Battle', 'wait_for_ap_regeneration')]: { type: 'switch', value: true },
      [taskOptionKey('Battle', 'navigate_quest')]: { type: 'switch', value: true },
    },
  };
  const activeHtml = renderWithProviders(
    React.createElement(battleLauncherMod.BattleLauncher, {
      instanceId: 'inst-1',
      task: activeTask,
      disabled: false,
      defaultMoreOptionsOpen: true,
    }),
  );
  // Refill resource appears before refill count stepper, and 1/5/10 presets appear
  const resIdx = activeHtml.indexOf('data-testid="battle-refill-resource-Gold"');
  const countIdx = activeHtml.indexOf('data-testid="battle-refill-count-section"');
  assert.ok(resIdx > 0 && countIdx > resIdx, 'refill resource pills must precede count stepper');
  assert.match(activeHtml, /data-testid="battle-refill-preset-1"/);
  assert.match(activeHtml, /data-testid="battle-refill-preset-5"[^>]*aria-pressed="true"/);
  assert.match(activeHtml, /data-testid="battle-refill-preset-10"/);
  assert.match(activeHtml, /data-testid="battle-runs-preset-10"[^>]*aria-pressed="true"/);
  // Active count badge shows 2 active secondary options
  assert.match(activeHtml, /data-testid="battle-more-options-badge"[^>]*>已开 2 项</);
  // Quest bar shows localized quest fallback + phase, with raw questKey ONLY inside title attribute
  assert.match(
    activeHtml,
    /data-testid="battle-launcher-quest-label"[^>]*title="CN\/93000002\/3"[^>]*>关卡 #93000002 · 阶段 3</,
  );

  // 3. QuestLauncher also displays Chinese name + phase with questKey moved to tooltip
  const navTask: SelectedTask = {
    id: 'nav-1',
    taskName: 'FGAA.Navigate',
    enabled: true,
    expanded: true,
    optionValues: {
      [taskOptionKey('Navigate', 'quest_config')]: {
        type: 'input',
        values: {
          value: JSON.stringify({
            version: 1,
            region: 'cn',
            dataVersion: 1,
            quest: { id: 93000002, phase: 3 },
          }),
        },
      },
    },
  };
  const questHtml = renderWithProviders(
    React.createElement(questLauncherMod.QuestLauncher, {
      instanceId: 'inst-1',
      task: navTask,
      disabled: false,
    }),
  );
  assert.match(
    questHtml,
    /data-testid="quest-launcher-quest-label"[^>]*title="CN\/93000002\/3"[^>]*>关卡 #93000002 · 阶段 3</,
  );
  assert.doesNotMatch(questHtml, />CN\/93000002\/3</);
});

// ============================================================================
// H-P1-2: Dead components removed cleanly
// ============================================================================

test('H-P1-2: dead DeviceSelector.tsx and AndroidVirtualSetup.tsx are deleted with zero dangling exports', () => {
  assert.equal(existsSync(resolve(mxuRoot, 'src/components/DeviceSelector.tsx')), false);
  assert.equal(
    existsSync(resolve(mxuRoot, 'src/components/connection/AndroidVirtualSetup.tsx')),
    false,
  );
  const indexSrc = readFileSync(resolve(mxuRoot, 'src/components/index.ts'), 'utf8');
  assert.doesNotMatch(indexSrc, /DeviceSelector/);
});

// ============================================================================
// H-P1-3: BackgroundUpdateCenterModal convergence, zero jargon, localized summaries
// ============================================================================

test('H-P1-3: BackgroundUpdateCenterModal converges to summary card when up to date, removes 4-tab bar, reveals pending cards automatically, and localizes all provider summaries', () => {
  bgUpdateStoreMod.useBackgroundUpdateStore.getState().resetForTests();
  try {
    // 1. All up to date -> compact "全部已是最新" summary card + collapsed "查看全部数据模块", no 4-tab filter bar
    bgUpdateStoreMod.useBackgroundUpdateStore.setState({ modalOpen: true });
    const clearHtml = renderWithProviders(
      React.createElement(bgUpdateModalMod.BackgroundUpdateCenterModal),
    );
    assert.match(clearHtml, /data-testid="bg-update-all-clear-card"/);
    assert.match(clearHtml, /全部已是最新/);
    assert.match(clearHtml, /一键检查更新/);
    assert.match(clearHtml, /aria-expanded="false"[^>]*data-testid="bg-update-all-modules-toggle"/);
    assert.match(clearHtml, /查看全部数据模块/);
    assert.doesNotMatch(clearHtml, /data-testid="bg-update-all-modules-panel"/);
    assert.doesNotMatch(clearHtml, /data-testid="bg-update-filter-/);
    assert.doesNotMatch(clearHtml, /role="tablist"/);

    // 2. Expanded "查看全部数据模块" reveals all 7 modules with per-module check buttons
    const expandedHtml = renderWithProviders(
      React.createElement(bgUpdateModalMod.BackgroundUpdateCenterModal, {
        defaultModulesExpanded: true,
      }),
    );
    assert.match(expandedHtml, /data-testid="bg-update-all-modules-panel"/);
    assert.match(expandedHtml, /data-testid="bg-update-card-chaldea_data"/);
    assert.match(expandedHtml, /data-testid="bg-update-card-wiki_localization"/);
    assert.match(expandedHtml, /data-testid="bg-update-action-chaldea_data"/);
    assert.doesNotMatch(expandedHtml, /OTA|五分区向量索引|models\.dev|MaaFramework &amp; OCR|元数据/);

    // 3. Pending metered update automatically shows actionable card & metered confirmation banner
    const baseItems = bgUpdateStoreMod.useBackgroundUpdateStore.getState().items;
    bgUpdateStoreMod.useBackgroundUpdateStore.setState({
      modalOpen: true,
      network: { online: true, metered: true, transport: 'cellular', source: 'android_native' },
      items: {
        ...baseItems,
        chaldea_data: {
          ...baseItems.chaldea_data,
          status: 'awaiting_confirm',
          currentVersion: 'v1',
          availableVersion: 'v2',
          estimatedBytes: 2_000_000,
          summary: 'chaldea_pending_files:3',
        },
      },
    });
    const pendingHtml = renderWithProviders(
      React.createElement(bgUpdateModalMod.BackgroundUpdateCenterModal),
    );
    assert.match(pendingHtml, /data-testid="bg-update-actionable-section"/);
    assert.match(pendingHtml, /data-testid="bg-update-metered-banner"/);
    assert.match(pendingHtml, /data-testid="bg-update-card-chaldea_data"/);
    assert.match(pendingHtml, /待更新 3 个文件/);
    assert.doesNotMatch(pendingHtml, /3 files/);
    assert.match(pendingHtml, /data-testid="bg-update-policy-toggle"/);

    // 4. All structured & legacy summary formats localize cleanly in zh-CN
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('chaldea_pending_files:4', zhT),
      '待更新 4 个文件',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('models_catalog_counts:19:180', zhT),
      '19 家服务商 · 180 个模型',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('ugc_collections_pending:3:7', zhT),
      '3 个合集 · 7 处变更',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('ugc_collections_applied:2', zhT),
      '已同步 2 个合集',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('ugc_skills_pending:2', zhT),
      '2 个技能可更新',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('ugc_skills_applied:1', zhT),
      '已更新 1 个技能',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('wiki_loc_pending:2:15', zhT),
      '2 个译文库 · 涉及 15 位从者',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('wiki_loc_pending_repos:1', zhT),
      '1 个译文库可更新',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('wiki_loc_applied:1', zhT),
      '已同步 1 个译文库',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('3 files', zhT),
      '待更新 3 个文件',
    );
    assert.equal(
      bgUpdateModalMod.formatBackgroundUpdateSummary('19 / 180', zhT),
      '19 家服务商 · 180 个模型',
    );
  } finally {
    bgUpdateStoreMod.useBackgroundUpdateStore.getState().resetForTests();
  }
});

// ============================================================================
// H-P1-4: StressTestPanel, SupportLiquidityBar, ParetoComparisonModal noise reduction
// ============================================================================

test('H-P1-4: StressTestPanel hides synth block on zero failures, folds 4 constraints when failures exist, moves meta to tooltip, and explains 0.9 pass rate', () => {
  const formation = emptyFormation();
  formation.slots[0] = { ...formation.slots[0], svtId: 100100 };

  const baseReport: StressReport = {
    planId: 'plan-1',
    profile: 'fast',
    fingerprint: 'fp-1',
    generatedAt: '2026-12-28T00:00:00Z',
    totalScenarios: 256,
    uniqueKernelExecutions: 84,
    elapsedMs: 145,
    simPassRate: 1,
    execSafePassRate: 1,
    worstTurns: 3,
    failureClusters: [],
  };

  // Zero failures -> synthesis block hidden, plain-language 0.9 label visible, unique/elapsed moved to tooltip
  const zeroFailHtml = renderWithProviders(
    React.createElement(stressTestPanelMod.StressTestPanel, {
      planId: 'plan-1',
      formation,
      initialReport: baseReport,
    }),
  );
  assert.doesNotMatch(zeroFailHtml, /data-testid="stress-synth-section"/);
  assert.match(zeroFailHtml, /0\.9 乱数稳定率（最低伤害波动下通关率）/);
  assert.match(
    zeroFailHtml,
    /data-testid="stress-scenarios-meta"[^>]*title="共测试 256 局（84 种去重局势 · 耗时 145 ms）"/,
  );
  assert.doesNotMatch(zeroFailHtml, />[^<]*去重局势[^<]*</);

  // With failure clusters -> synthesis CTA shown, 4 constraints folded under "自定义补救范围"
  const failedReport: StressReport = {
    ...baseReport,
    simPassRate: 0.85,
    execSafePassRate: 0.85,
    failureClusters: [
      {
        clusterId: 'c1',
        wave: 3,
        turn: 3,
        category: 'damage_shortfall',
        probability: 0.15,
        sampleCount: 38,
        worstDeficit: { metric: 'hp', value: 12000 },
        minimalSeed: { seedHash: 'abc', rngMode: 'min_0.9', handsByTurn: {} },
        suggestedRemedyHint: '尝试补充攻击增益',
      },
    ],
  };
  const failedCollapsedHtml = renderWithProviders(
    React.createElement(stressTestPanelMod.StressTestPanel, {
      planId: 'plan-1',
      formation,
      initialReport: failedReport,
    }),
  );
  assert.match(failedCollapsedHtml, /data-testid="stress-synth-section"/);
  assert.match(failedCollapsedHtml, /data-testid="stress-synth-run-btn"/);
  assert.match(
    failedCollapsedHtml,
    /data-testid="stress-synth-constraints-toggle"[^>]*aria-expanded="false"/,
  );
  assert.match(failedCollapsedHtml, /自定义补救范围/);
  assert.doesNotMatch(failedCollapsedHtml, /data-testid="stress-synth-constraints-panel"/);

  const failedExpandedHtml = renderWithProviders(
    React.createElement(stressTestPanelMod.StressTestPanel, {
      planId: 'plan-1',
      formation,
      initialReport: failedReport,
      defaultSynthConstraintsOpen: true,
    }),
  );
  assert.match(failedExpandedHtml, /data-testid="stress-synth-constraints-panel"/);
  assert.match(failedExpandedHtml, /data-testid="synth-constraint-unused-skills"/);
  assert.match(failedExpandedHtml, /data-testid="synth-constraint-p0-only"/);
});

test('H-P1-4: SupportLiquidityBar uses calm neutral single-line hint when insufficient and folds 5 secondary metrics in ready state', async () => {
  const emptyStore = new TelemetryStore(new InMemoryTelemetryAdapter());
  const baseCriteria = {
    ...emptyExtendedSupportCriteria(),
    servantId: 504500,
    minNpLevel: 2,
  };
  const insufficientHtml = renderWithProviders(
    React.createElement(liquidityBarMod.SupportLiquidityBar, {
      criteria: baseCriteria,
      server: 'CN',
      store: emptyStore,
      initialLoading: false,
      onApplyPatch: () => {},
    }),
  );
  assert.match(insufficientHtml, /data-status="insufficient_samples"/);
  assert.doesNotMatch(insufficientHtml, /border-warning|bg-warning|text-warning/);
  assert.match(insufficientHtml, /0 次换池/);

  // Seed >= 15 independent draws via real ingestLiquiditySnapshot API for ready state
  const readyStore = new TelemetryStore(new InMemoryTelemetryAdapter());
  const now = Date.now();
  for (let i = 0; i < 20; i += 1) {
    await readyStore.ingestLiquiditySnapshot({
      schemaVersion: 1,
      profileId: 'default',
      server: 'CN',
      observedAt: now - (20 - i) * 60_000,
      refreshesUsed: 0,
      scrollsPerformed: 1,
      tabSnapshots: [
        {
          classTab: 'CASTER',
          refreshAttempt: 0,
          listSnapshotDigest: `digest-${i}`,
          topRowDigests: [`row-${i}`],
          rows: [
            {
              classTab: 'CASTER',
              servantId: 504500,
              formId: null,
              ceId: 9400001,
              ceMlb: true,
              npBucket: i < 12 ? 2 : 1,
              skill10Mask: 0b111,
              append2Ten: true,
              classBoardBucket: 1000,
              grandBoardBucket: null,
            },
          ],
        },
      ],
    });
  }

  const readyCollapsedHtml = renderWithProviders(
    React.createElement(liquidityBarMod.SupportLiquidityBar, {
      criteria: baseCriteria,
      server: 'CN',
      resolvedClassTab: 'CASTER',
      store: readyStore,
      initialLoading: false,
      onApplyPatch: () => {},
    }),
  );
  assert.match(readyCollapsedHtml, /data-status="ready"/);
  assert.match(readyCollapsedHtml, /data-testid="support-liquidity-hit-rate"/);
  assert.match(readyCollapsedHtml, /data-testid="support-liquidity-amortized-cost"/);
  assert.match(
    readyCollapsedHtml,
    /aria-expanded="false"[^>]*data-testid="support-liquidity-details-toggle"/,
  );
  assert.match(readyCollapsedHtml, /data-testid="support-liquidity-relax-toggle"/);
  assert.doesNotMatch(readyCollapsedHtml, /data-testid="support-liquidity-details-panel"/);

  const readyExpandedHtml = renderWithProviders(
    React.createElement(liquidityBarMod.SupportLiquidityBar, {
      criteria: baseCriteria,
      server: 'CN',
      resolvedClassTab: 'CASTER',
      store: readyStore,
      initialLoading: false,
      defaultDetailsOpen: true,
      onApplyPatch: () => {},
    }),
  );
  assert.match(readyExpandedHtml, /data-testid="support-liquidity-details-panel"/);
  assert.match(readyExpandedHtml, /data-testid="support-liquidity-reuse-note"/);
});

test('H-P1-4: ParetoComparisonModal collapses scatter plot by default and defines /100 AP unit for Drop/AP', () => {
  const store = new TelemetryStore(new InMemoryTelemetryAdapter());
  const entries = [
    { id: 'p1', data: { autoskill_name: '六加成队', autoskill_cmd: 'a1,b1,c1', fgaa_pareto: { bonusCeCount: 6 } } },
    { id: 'p2', data: { autoskill_name: '五加成快队', autoskill_cmd: 'a1,b1', fgaa_pareto: { bonusCeCount: 5 } } },
  ];

  const collapsedHtml = renderWithProviders(
    React.createElement(paretoModalMod.ParetoComparisonModal, {
      open: true,
      onClose: () => {},
      entries,
      store,
    }),
  );
  assert.match(collapsedHtml, /data-testid="pareto-chart-toggle"[^>]*aria-expanded="false"/);
  assert.match(collapsedHtml, /查看效率分布图/);
  assert.doesNotMatch(collapsedHtml, /data-testid="pareto-chart-body"/);
  assert.match(collapsedHtml, /\/100 AP/);
  assert.match(collapsedHtml, /每 100 AP 掉落收益指数/);

  const expandedHtml = renderWithProviders(
    React.createElement(paretoModalMod.ParetoComparisonModal, {
      open: true,
      onClose: () => {},
      entries,
      store,
      defaultChartOpen: true,
    }),
  );
  assert.match(expandedHtml, /data-testid="pareto-chart-body"/);
  assert.match(expandedHtml, /<svg\b/);
});

// ============================================================================
// H-P1-5: OtherLauncher readable channel names (collapsed) & plain-language ember limits
// ============================================================================

test('H-P1-5: OtherLauncher hides StartGame package override in collapsible with readable Chinese channel names and rewrites ember limit labels', () => {
  // Every known package across all servers has a mapped label key
  for (const pkgs of Object.values(startGamePackagesByServer)) {
    for (const pkg of pkgs) {
      assert.ok(START_GAME_PACKAGE_LABEL_KEYS[pkg], `Missing channel label key for ${pkg}`);
    }
  }

  const startTask: SelectedTask = {
    id: 'sg-1',
    taskName: 'FGAA.StartGame',
    enabled: true,
    expanded: true,
    optionValues: {},
  };
  androidServerStoreMod.useAndroidServerStore.setState({ packageName: '' });

  // Collapsed by default
  const sgCollapsedHtml = renderWithProviders(
    React.createElement(otherLauncherMod.OtherLauncher, {
      instanceId: 'inst-1',
      task: startTask,
      disabled: false,
    }),
  );
  assert.match(sgCollapsedHtml, /data-testid="start-game-advanced-toggle"[^>]*aria-expanded="false"/);
  assert.match(sgCollapsedHtml, /高级：指定渠道客户端/);
  assert.match(sgCollapsedHtml, /B 站官服/);
  assert.doesNotMatch(sgCollapsedHtml, /data-testid="start-game-advanced-panel"/);

  // Expanded reveals all 8 CN channels with readable Chinese names
  const sgExpandedHtml = renderWithProviders(
    React.createElement(otherLauncherMod.OtherLauncher, {
      instanceId: 'inst-1',
      task: startTask,
      disabled: false,
      defaultChannelAdvancedOpen: true,
    }),
  );
  assert.match(sgExpandedHtml, /B 站官服 \(com\.bilibili\.fatego\)/);
  assert.match(sgExpandedHtml, /应用宝服 \(com\.tencent\.tmgp\.fgo\)/);
  assert.match(sgExpandedHtml, /小米服 \(com\.bilibili\.fgo\.mi\)/);
  assert.match(sgExpandedHtml, /九游服（UC） \(com\.bilibili\.fgo\.uc\)/);
  assert.match(sgExpandedHtml, /vivo 服 \(com\.bilibili\.fgo\.vivo\)/);
  assert.match(sgExpandedHtml, /4399 服 \(com\.bilibili\.fgo\.m4399\)/);
  assert.match(sgExpandedHtml, /渠道联运服 \(com\.bilibili\.uo\.fatego\)/);

  // PresentBox & Lottery use plain-language gold ember limits + per-stack hint
  const pbTask: SelectedTask = {
    id: 'pb-1',
    taskName: 'FGAA.PresentBox',
    enabled: true,
    expanded: true,
    optionValues: {},
  };
  const pbHtml = renderWithProviders(
    React.createElement(otherLauncherMod.OtherLauncher, {
      instanceId: 'inst-1',
      task: pbTask,
      disabled: false,
    }),
  );
  assert.match(pbHtml, />单格最多领几张金种火</);
  assert.match(pbHtml, /单格堆叠数不超过此值才领取，填 0 表示不限制单格/);
  assert.match(pbHtml, />总共最多领几张金种火</);
  assert.doesNotMatch(pbHtml, />[^<]*(?:每组金种火数量上限|金种火总数上限)[^<]*</);

  // ClaimMailbox renders concise one-click summary and dynamic exchange-ticket switch hint (default OFF / toggled ON)
  const cmOffTask: SelectedTask = {
    id: 'cm-1',
    taskName: 'FGAA.ClaimMailbox',
    enabled: true,
    expanded: true,
    optionValues: {},
  };
  const cmOffHtml = renderWithProviders(
    React.createElement(otherLauncherMod.OtherLauncher, {
      instanceId: 'inst-1',
      task: cmOffTask,
      disabled: false,
    }),
  );
  assert.match(cmOffHtml, /data-testid="other-launcher-claim-mailbox"/);
  assert.match(cmOffHtml, /data-testid="claim-mailbox-exchange-tickets-switch"/);
  assert.match(cmOffHtml, /同时兑换材料兑换券/);
  assert.match(cmOffHtml, /默认关闭：不领取、不触碰材料兑换券，仅领取普通礼物。/);
  assert.doesNotMatch(cmOffHtml, /优先兑换库存最少的素材/);

  const cmOnTask: SelectedTask = {
    id: 'cm-2',
    taskName: 'FGAA.ClaimMailbox',
    enabled: true,
    expanded: true,
    optionValues: {
      [taskOptionKey('ClaimMailbox', 'claim_exchange_tickets')]: { type: 'switch', value: true },
    },
  };
  const cmOnHtml = renderWithProviders(
    React.createElement(otherLauncherMod.OtherLauncher, {
      instanceId: 'inst-1',
      task: cmOnTask,
      disabled: false,
    }),
  );
  assert.match(cmOnHtml, /开启后将自动打开材料兑换券，对比各候选素材的当前持有数，优先兑换库存最少的素材。/);
});

// ============================================================================
// #37 Sync: taskInterface.ts <-> resources/mxu/interface.json <-> resources/mxu/i18n/*.json <-> taskSearch.ts
// ============================================================================

test('#37 sync: createFgaInterface matches resources/mxu/interface.json and taskSearch hits Chinese group names', () => {
  const exported = createFgaInterface();
  exported.languages = {
    zh_cn: 'i18n/zh-CN.json',
    zh_tw: 'i18n/zh-TW.json',
    en_us: 'i18n/en-US.json',
    ja_jp: 'i18n/ja-JP.json',
    ko_kr: 'i18n/ko-KR.json',
  };
  const onDisk = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/interface.json'), 'utf8'),
  ) as ProjectInterface;
  assert.deepEqual(exported, onDisk);

  const localeCheck = [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const;

  for (const [locale, bundle] of localeCheck) {
    const json = JSON.parse(
      readFileSync(resolve(repoRoot, `resources/mxu/i18n/${locale}.json`), 'utf8'),
    ) as Record<string, string>;
    assert.equal(json['taskGroups.farming'], bundle.taskGroups.farming, `${locale} farming`);
    assert.equal(json['taskGroups.utility'], bundle.taskGroups.utility, `${locale} utility`);
    assert.equal(
      json['taskPresets.battleDesc'],
      bundle.taskPresets.battleDesc,
      `${locale} battleDesc`,
    );
  }

  // taskSearch.ts hits Chinese group names directly
  const zhTranslations = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/i18n/zh-CN.json'), 'utf8'),
  ) as Record<string, string>;
  const index = buildTaskSearchIndex(exported, zhTranslations, () => 'text');

  const farmingHits = searchTasks(index, '高频刷本').map((item) => item.name);
  assert.deepEqual(farmingHits, ['FGAA.Battle', 'FGAA.Navigate', 'FGAA.StartGame']);

  const utilityHits = searchTasks(index, '养成与辅助工具').map((item) => item.name);
  assert.deepEqual(utilityHits, [
    'FGAA.ClaimMailbox',
    'FGAA.FP',
    'FGAA.Lottery',
    'FGAA.PresentBox',
    'FGAA.CEBomb',
    'FGAA.ServantLevel',
    'FGAA.SupportImageMaker',
  ]);
});

// ============================================================================
// 5-Locale Parity & UI Design Guideline Guardrails
// ============================================================================

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [];
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') keys.push(full);
    else if (v && typeof v === 'object') keys.push(...collectKeys(v, full));
  }
  return keys.sort();
}

test('Wave 3 Home P1: all 5 locales are 100% key-synchronized, jargon-free, and edited components obey UI color rules', () => {
  const coreBundles = [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const;
  const baseCoreKeys = collectKeys(coreUiZhCN);
  for (const [locale, bundle] of coreBundles) {
    assert.deepEqual(collectKeys(bundle), baseCoreKeys, `coreUi key mismatch in ${locale}`);
  }

  const updateBundles = [
    ['zh-CN', updatesZhCN],
    ['zh-TW', updatesZhTW],
    ['en-US', updatesEnUS],
    ['ja-JP', updatesJaJP],
    ['ko-KR', updatesKoKR],
  ] as const;
  const baseUpdateKeys = collectKeys(updatesZhCN);
  for (const [locale, bundle] of updateBundles) {
    assert.deepEqual(collectKeys(bundle), baseUpdateKeys, `updates key mismatch in ${locale}`);
    // No technical jargon in modal subtitle or provider titles/descriptions
    const u = bundle.updates;
    assert.doesNotMatch(u.modal.subtitle, /\bOTA\b|models\.dev|MaaFramework/i);
    for (const provider of Object.values(u.providers)) {
      assert.doesNotMatch(provider.title, /\bOTA\b|models\.dev|MaaFramework/i);
      assert.doesNotMatch(provider.desc, /\bOTA\b|五分区向量索引|五分區向量索引|5-partition|5 分割|5분할|models\.dev/i);
    }
  }

  const stressDicts = [
    ['zh-CN', stressTestZhCNDict],
    ['zh-TW', stressTestZhTWDict],
    ['en-US', stressTestEnUSDict],
    ['ja-JP', stressTestJaJPDict],
    ['ko-KR', stressTestKoKRDict],
  ] as const;
  const baseStressKeys = Object.keys(stressTestZhCNDict).sort();
  for (const [locale, dict] of stressDicts) {
    assert.deepEqual(Object.keys(dict).sort(), baseStressKeys, `stressTest key mismatch in ${locale}`);
  }

  const telemetryDicts = [
    ['zh-CN', telemetryZhCNDict],
    ['zh-TW', telemetryZhTWDict],
    ['en-US', telemetryEnUSDict],
    ['ja-JP', telemetryJaJPDict],
    ['ko-KR', telemetryKoKRDict],
  ] as const;
  const baseTelemetryKeys = Object.keys(telemetryZhCNDict).sort();
  for (const [locale, dict] of telemetryDicts) {
    assert.deepEqual(
      Object.keys(dict).sort(),
      baseTelemetryKeys,
      `telemetry key mismatch in ${locale}`,
    );
  }

  // Zero Chinese character leakage in en-US and ko-KR bundles
  const hanRe = /\p{Script=Han}/u;
  for (const [name, value] of [
    ['en-US coreUi', JSON.stringify(coreUiEnUS)],
    ['en-US updates', JSON.stringify(updatesEnUS)],
    ['en-US stressTest', JSON.stringify(stressTestEnUSDict)],
    ['en-US telemetry', JSON.stringify(telemetryEnUSDict)],
    ['ko-KR coreUi', JSON.stringify(coreUiKoKR)],
    ['ko-KR updates', JSON.stringify(updatesKoKR)],
    ['ko-KR stressTest', JSON.stringify(stressTestKoKRDict)],
    ['ko-KR telemetry', JSON.stringify(telemetryKoKRDict)],
  ] as const) {
    assert.equal(hanRe.test(value), false, `${name} must not leak CJK Han characters`);
  }

  // UI guideline checks on all modified components
  const editedComponents = [
    'src/fgaa/BattleLauncher.tsx',
    'src/fgaa/QuestLauncher.tsx',
    'src/fgaa/OtherLauncher.tsx',
    'src/fgaa/StressTestPanel.tsx',
    'src/fgaa/updates/BackgroundUpdateCenterModal.tsx',
    'src/fgaa/telemetry/SupportLiquidityBar.tsx',
    'src/fgaa/telemetry/ParetoComparisonModal.tsx',
    'src/components/connection/AndroidConnectionModal.tsx',
  ];
  for (const rel of editedComponents) {
    const src = readFileSync(resolve(mxuRoot, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\bbg-white\b|\bbg-gray-\d+|\bbg-slate-\d+|\btext-gray-\d+|\btext-slate-\d+|\bbg-accent\s+text-white\b|\btext-white\s+bg-accent\b/,
      `${rel} must use semantic MXU theme tokens and accent-action`,
    );
  }
});
