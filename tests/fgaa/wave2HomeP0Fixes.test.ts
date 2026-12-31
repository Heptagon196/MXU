import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
import type { RuntimeRun } from '../../src/fgaa/runtimeEvents';
import { coreUiZhCN } from '../../src/fgaa/locales/zh-CN/coreUi';
import { coreUiZhTW } from '../../src/fgaa/locales/zh-TW/coreUi';
import { coreUiEnUS } from '../../src/fgaa/locales/en-US/coreUi';
import { coreUiJaJP } from '../../src/fgaa/locales/ja-JP/coreUi';
import { coreUiKoKR } from '../../src/fgaa/locales/ko-KR/coreUi';
import mxuZhCN from '../../src/i18n/locales/zh-CN';
import mxuZhTW from '../../src/i18n/locales/zh-TW';
import mxuEnUS from '../../src/i18n/locales/en-US';
import mxuJaJP from '../../src/i18n/locales/ja-JP';
import mxuKoKR from '../../src/i18n/locales/ko-KR';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const repoRoot = resolve(mxuRoot, '../..');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let appStoreMod: typeof import('../../src/stores/appStore.ts');
let battleStoreMod: typeof import('../../src/fgaa/battleStore.ts');
let runtimeStoreMod: typeof import('../../src/stores/fgaaRuntimeStore.ts');
let chaldeaDataStoreMod: typeof import('../../src/fgaa/chaldea/chaldeaDataStore.ts');
let autoComponentMod: typeof import('../../src/fgaa/automationComponent.ts');
let hostReadinessMod: typeof import('../../src/fgaa/hostReadinessStore.ts');
let addTaskPanelMod: typeof import('../../src/components/AddTaskPanel.tsx');
let taskListMod: typeof import('../../src/components/TaskList.tsx');
let battleLauncherMod: typeof import('../../src/fgaa/BattleLauncher.tsx');
let connectionPanelMod: typeof import('../../src/components/ConnectionPanel.tsx');
let tabBarMod: typeof import('../../src/components/TabBar.tsx');
let appBootScreenMod: typeof import('../../src/fgaa/AppBootScreen.tsx');
let promptModalMod: typeof import('../../src/fgaa/AutomationComponentPromptModal.tsx');
let runtimeStatusMod: typeof import('../../src/fgaa/RuntimeStatus.tsx');
let battleStatsMod: typeof import('../../src/fgaa/BattleRunStatistics.tsx');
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
    cacheDir: join(tmpdir(), `mxu-wave2-home-p0-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    ssr: { noExternal: ['zustand'] },
    plugins: [
      {
        name: 'ssr-zustand-live-state',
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

  appStoreMod = await server.ssrLoadModule('/src/stores/appStore.ts');
  battleStoreMod = await server.ssrLoadModule('/src/fgaa/battleStore.ts');
  runtimeStoreMod = await server.ssrLoadModule('/src/stores/fgaaRuntimeStore.ts');
  chaldeaDataStoreMod = await server.ssrLoadModule('/src/fgaa/chaldea/chaldeaDataStore.ts');
  autoComponentMod = await server.ssrLoadModule('/src/fgaa/automationComponent.ts');
  hostReadinessMod = await server.ssrLoadModule('/src/fgaa/hostReadinessStore.ts');
  addTaskPanelMod = await server.ssrLoadModule('/src/components/AddTaskPanel.tsx');
  taskListMod = await server.ssrLoadModule('/src/components/TaskList.tsx');
  battleLauncherMod = await server.ssrLoadModule('/src/fgaa/BattleLauncher.tsx');
  connectionPanelMod = await server.ssrLoadModule('/src/components/ConnectionPanel.tsx');
  tabBarMod = await server.ssrLoadModule('/src/components/TabBar.tsx');
  appBootScreenMod = await server.ssrLoadModule('/src/fgaa/AppBootScreen.tsx');
  promptModalMod = await server.ssrLoadModule('/src/fgaa/AutomationComponentPromptModal.tsx');
  runtimeStatusMod = await server.ssrLoadModule('/src/fgaa/RuntimeStatus.tsx');
  battleStatsMod = await server.ssrLoadModule('/src/fgaa/BattleRunStatistics.tsx');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// H-P0-1: interface.json preset & groups, pendingEngine removal,
//         AddTaskPanel specialExpanded=false, BattleLauncher empty CTA
// ============================================================================

test('H-P0-1: resources/mxu/interface.json defines default Battle preset, 2 clear task groups, and removes duplicate $tasks.pendingEngine', () => {
  const pi = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/interface.json'), 'utf8'),
  ) as ProjectInterface;

  assert.equal(pi.interface_version, 2);
  assert.equal(pi.task.length, 10);

  // Preset: single default Battle preset so first launch lands with 1 ready farming tab
  assert.ok(Array.isArray(pi.preset) && pi.preset.length >= 1, 'interface.json must declare preset');
  const battlePreset = pi.preset.find((p) => p.task?.some((item) => item.name === 'FGAA.Battle'));
  assert.ok(battlePreset, 'must include a default FGAA.Battle preset');
  assert.equal(battlePreset.label, '$tasks.modes.Battle');

  // Groups: farming vs utility, covering all 10 tasks
  assert.ok(Array.isArray(pi.group) && pi.group.length === 2, 'interface.json must declare 2 task groups');
  const groupNames = new Set(pi.group.map((g) => g.name));
  assert.deepEqual(groupNames, new Set(['farming', 'utility']));

  for (const task of pi.task) {
    assert.ok(
      task.group && task.group.length > 0 && task.group.every((g) => groupNames.has(g)),
      `task ${task.name} must belong to a declared group`,
    );
    assert.notEqual(
      task.description,
      '$tasks.pendingEngine',
      `task ${task.name} must not repeat $tasks.pendingEngine`,
    );
  }
  const startGame = pi.task.find((t) => t.name === 'FGAA.StartGame');
  assert.equal(startGame?.description, '$tasks.startGameDetail');
  const claimMailbox = pi.task.find((t) => t.name === 'FGAA.ClaimMailbox');
  assert.equal(claimMailbox?.description, '$tasks.claimMailboxDetail');
  assert.equal(claimMailbox?.entry, 'FGAA_ClaimMailbox');
});

test('H-P0-1: AddTaskPanel collapses special desktop tasks by default and renders localized game task groups', () => {
  const pi = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/interface.json'), 'utf8'),
  ) as ProjectInterface;
  const zhInterfaceTranslations = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/i18n/zh-CN.json'), 'utf8'),
  ) as Record<string, string>;

  appStoreMod.useAppStore.setState({
    projectInterface: pi,
    interfaceTranslations: { zh_cn: zhInterfaceTranslations },
    language: 'zh-CN',
    instances: [
      {
        id: 'inst-1',
        name: '刷本',
        controllerName: 'Android',
        resourceName: 'Cn',
        selectedTasks: [],
        isRunning: false,
      },
    ],
    activeInstanceId: 'inst-1',
  });

  const html = renderWithProviders(React.createElement(addTaskPanelMod.AddTaskPanel));
  // Both groups render with localized Chinese labels
  assert.match(html, /高频刷本/);
  assert.match(html, /养成与辅助工具/);
  assert.match(html, /刷本/);
  assert.match(html, /无限池/);
  // Special desktop tasks header is collapsed by default (aria-expanded="false") and its buttons are not expanded
  assert.match(html, /aria-expanded="false"[^>]*>[^<]*<svg[\s\S]*?特殊任务/);
  assert.doesNotMatch(html, /add-task-panel-section-special/);
  assert.doesNotMatch(html, /电脑操作|结束进程/);

  // TaskList PresetSelector renders the default Battle preset card with localized description
  const taskListHtml = renderWithProviders(React.createElement(taskListMod.TaskList));
  assert.match(taskListHtml, /刷本/);
  assert.match(taskListHtml, /预置自动刷本任务/);

  // TaskItem suppresses legacy $tasks.pendingEngine while keeping queuedSnapshot running lock
  const taskItemSrc = readFileSync(resolve(mxuRoot, 'src/components/TaskItem.tsx'), 'utf8');
  assert.match(taskItemSrc, /\$tasks\.pendingEngine/);
  assert.match(taskItemSrc, /queuedSnapshot/);
});

test('H-P0-1: BattleLauncher shows direct Create / Import Battle Config CTA when no configs exist for current server', () => {
  battleStoreMod.useBattleStore.setState({
    library: { version: 1, entries: [] },
    loading: false,
    blocked: false,
  });

  const battleTask: SelectedTask = {
    id: 'task-battle-1',
    taskName: 'FGAA.Battle',
    enabled: true,
    expanded: true,
    optionValues: {},
  };

  const html = renderWithProviders(
    React.createElement(battleLauncherMod.BattleLauncher, {
      instanceId: 'inst-1',
      task: battleTask,
      disabled: false,
    }),
  );

  assert.match(html, /data-testid="battle-launcher-empty-state"/);
  assert.match(html, /data-testid="battle-launcher-go-to-library"/);
  assert.match(html, /前往新建 \/ 导入战斗配置/);
  assert.match(html, /accent-action/);
});

// ============================================================================
// H-P0-2: Desktop Game Server label, Onboarding copy, TabBar dedup & single-instance Dashboard
// ============================================================================

test('H-P0-2: ConnectionPanel labels resource dropdown as Game Server in FGAA mode and onboarding removes resource-loading jargon', () => {
  const pi = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/interface.json'), 'utf8'),
  ) as ProjectInterface;
  const zhInterfaceTranslations = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/i18n/zh-CN.json'), 'utf8'),
  ) as Record<string, string>;

  appStoreMod.useAppStore.setState({
    projectInterface: pi,
    interfaceTranslations: { zh_cn: zhInterfaceTranslations },
    language: 'zh-CN',
    connectionPanelExpanded: true,
    instances: [
      {
        id: 'inst-conn',
        name: '刷本',
        controllerName: 'Android',
        resourceName: 'Cn',
        selectedTasks: [],
        isRunning: false,
      },
    ],
    activeInstanceId: 'inst-conn',
    selectedResource: { 'inst-conn': 'Cn' },
  });

  const html = renderWithProviders(React.createElement(connectionPanelMod.ConnectionPanel));
  assert.match(html, /data-testid="connection-server-select"/);
  assert.match(html, /游戏区服/);
  assert.doesNotMatch(html, /选择资源包/);

  // Onboarding copy across all 5 locales must avoid "加载资源" / "load resources" jargon
  assert.doesNotMatch(mxuZhCN.onboarding.message, /加载资源/);
  assert.doesNotMatch(mxuZhTW.onboarding.message, /載入資源/);
  assert.doesNotMatch(mxuEnUS.onboarding.message, /load resources/i);
  assert.doesNotMatch(mxuJaJP.onboarding.message, /リソースを読み込/);
  assert.doesNotMatch(mxuKoKR.onboarding.message, /리소스를 로드/);
  assert.doesNotMatch(coreUiZhCN.onboarding.connectMessage, /加载资源/);
  assert.doesNotMatch(coreUiEnUS.onboarding.connectMessage, /load resources/i);
});

test('H-P0-2: TabBar hides duplicate settings & legacy update bell under ProductShell and hides Dashboard icon for single instance', () => {
  const pi = JSON.parse(
    readFileSync(resolve(repoRoot, 'resources/mxu/interface.json'), 'utf8'),
  ) as ProjectInterface;

  appStoreMod.useAppStore.setState({
    projectInterface: pi,
    language: 'zh-CN',
    currentPage: 'main',
    updateInfo: { hasUpdate: true, version: '9.9.9', currentVersion: '0.1.0' } as never,
    downloadStatus: 'idle',
    instances: [
      {
        id: 'inst-single',
        name: '刷本',
        selectedTasks: [],
        isRunning: false,
      },
    ],
    activeInstanceId: 'inst-single',
  });

  // Hosted inside ProductShell with 1 instance: no Settings button, no legacy update bell, no Dashboard button
  const hostedSingleHtml = renderWithProviders(
    React.createElement(
      tabBarMod.ProductShellHostContext.Provider,
      { value: true },
      React.createElement(tabBarMod.TabBar),
    ),
  );
  assert.doesNotMatch(hostedSingleHtml, /data-testid="tabbar-settings-btn"/);
  assert.doesNotMatch(hostedSingleHtml, /data-testid="tabbar-dashboard-btn"/);
  assert.doesNotMatch(hostedSingleHtml, /animate-bell-shake/);

  // Hosted inside ProductShell with 2 instances: Dashboard button appears while Settings & legacy bell remain hidden
  appStoreMod.useAppStore.setState({
    instances: [
      { id: 'inst-1', name: '国服', selectedTasks: [], isRunning: false },
      { id: 'inst-2', name: '日服', selectedTasks: [], isRunning: false },
    ],
    activeInstanceId: 'inst-1',
  });
  const hostedMultiHtml = renderWithProviders(
    React.createElement(
      tabBarMod.ProductShellHostContext.Provider,
      { value: true },
      React.createElement(tabBarMod.TabBar),
    ),
  );
  assert.match(hostedMultiHtml, /data-testid="tabbar-dashboard-btn"/);
  assert.doesNotMatch(hostedMultiHtml, /data-testid="tabbar-settings-btn"/);
  assert.doesNotMatch(hostedMultiHtml, /animate-bell-shake/);

  // Standalone MXU (not hosted in ProductShell): Settings button remains available
  const standaloneHtml = renderWithProviders(React.createElement(tabBarMod.TabBar));
  assert.match(standaloneHtml, /data-testid="tabbar-settings-btn"/);

  // When on dashboard view even with 1 instance, Dashboard toggle stays visible so user can exit dashboard
  appStoreMod.useAppStore.setState({
    currentPage: 'dashboard',
    instances: [{ id: 'inst-only', name: '刷本', selectedTasks: [], isRunning: false }],
    activeInstanceId: 'inst-only',
  });
  const onDashboardSingleHtml = renderWithProviders(
    React.createElement(
      tabBarMod.ProductShellHostContext.Provider,
      { value: true },
      React.createElement(tabBarMod.TabBar),
    ),
  );
  assert.match(onDashboardSingleHtml, /data-testid="tabbar-dashboard-btn"/);

  // Verify TabBar context menu preserves desktop Dashboard entry and ProductShell wraps children
  const tabBarSrc = readFileSync(resolve(mxuRoot, 'src/components/TabBar.tsx'), 'utf8');
  assert.match(tabBarSrc, /id:\s*'dashboard-view'/);
  const productShellSrc = readFileSync(resolve(mxuRoot, 'src/fgaa/ProductShell.tsx'), 'utf8');
  assert.match(productShellSrc, /ProductShellHostContext\.Provider\s+value=\{true\}/);
});

// ============================================================================
// H-P0-3: Boot screen player-friendly copy, slow-check enum localization,
//         and error-only download route switch button
// ============================================================================

test('H-P0-3: formatBootPhaseLabel localizes every enum without leaking English tokens and removes bridge jargon', () => {
  for (const phase of appBootScreenMod.KNOWN_BOOT_PHASES) {
    const label = appBootScreenMod.formatBootPhaseLabel(phase, zhT);
    assert.ok(label.length > 0);
    assert.equal(/[a-z]{4,}/i.test(label), false, `zh-CN boot phase "${phase}" leaked English: ${label}`);
  }
  assert.equal(appBootScreenMod.formatBootPhaseLabel('checking', zhT), '检查中');
  assert.equal(appBootScreenMod.formatBootPhaseLabel('downloading', zhT), '下载中');
  assert.equal(appBootScreenMod.formatBootPhaseLabel('compiling', zhT), '整理索引中');
  assert.equal(appBootScreenMod.formatBootPhaseLabel('unknown_xyz', zhT), '准备中');

  // Verify SSR slow-check view renders localized Chinese phases and no "桥接"
  chaldeaDataStoreMod.useChaldeaDataStore.setState({
    bootGateActive: true,
    bootSkipped: false,
    status: {
      ...chaldeaDataStoreMod.useChaldeaDataStore.getState().status,
      phase: 'checking',
      ready: false,
    },
  });
  autoComponentMod.useAutomationComponentStore.setState({
    bootGateActive: true,
    bootSkipped: false,
    bootPhase: 'checking',
    status: null,
  });
  hostReadinessMod.useHostReadinessStore.setState({ pathsReady: false });

  const slowHtml = renderWithProviders(
    React.createElement(appBootScreenMod.AppBootScreen, { initialSlowCheckElapsed: true }),
  );
  assert.match(slowHtml, /data-testid="fgaa-boot-slow-check-status"/);
  assert.match(slowHtml, /检查中/);
  assert.match(slowHtml, /本地环境/);
  assert.doesNotMatch(slowHtml, /桥接/);
  assert.doesNotMatch(slowHtml, /\bchecking\b|\bdownloading\b/);
});

test('H-P0-3: AppBootScreen hides route switch during normal download and reveals it only on error without technical jargon', () => {
  // Normal downloading state: route switch button MUST NOT appear
  chaldeaDataStoreMod.useChaldeaDataStore.setState({
    bootGateActive: false,
    bootSkipped: false,
    status: { ...chaldeaDataStoreMod.useChaldeaDataStore.getState().status, phase: 'ready', ready: true },
  });
  autoComponentMod.useAutomationComponentStore.setState({
    bootGateActive: true,
    bootSkipped: false,
    bootPhase: 'downloading',
    bootError: null,
    status: {
      componentId: 'automation-core',
      state: 'downloading',
      platform: 'windows',
      arch: 'x86_64',
      targetVersion: 'v6.1.0',
      maaVersion: 'v6.1.0',
      ocrRevision: 'abc',
      installedVersion: null,
      previousVersion: null,
      canRollback: false,
      maaDir: null,
      ocrResourceDir: null,
      downloadTotalBytes: 85 * 1024 * 1024,
      installedDiskBytes: 0,
      maaLoaded: false,
      maaLoadedVersion: null,
      requiresRestart: false,
      activeRouteLabel: null,
      activeRouteThirdParty: false,
      missingFiles: [],
      corruptFiles: [],
      lastError: null,
      failures: [],
      accelerator: { mode: 'auto', proxyProvider: 'gh_proxy', customUrl: '' },
      hasResumableCache: false,
    },
    progress: {
      state: 'downloading',
      phase: 'downloading',
      currentFileId: 'det',
      currentFileLabel: 'det.onnx',
      currentRoute: 'gh-proxy.com',
      currentRouteThirdParty: true,
      downloadedBytes: 40 * 1024 * 1024,
      totalBytes: 85 * 1024 * 1024,
      speedBytesPerSec: 2 * 1024 * 1024,
      completedFiles: 1,
      totalFiles: 5,
      message: '正在校验 SHA-256',
    },
  });

  const downloadingHtml = renderWithProviders(React.createElement(appBootScreenMod.AppBootScreen));
  assert.match(downloadingHtml, /核心识别与运行组件/);
  assert.doesNotMatch(downloadingHtml, /fgaa-boot-toggle-automation-accel/);
  assert.doesNotMatch(downloadingHtml, /MaaFramework \+ OCR|SHA-256|gh-proxy\.com|det\.onnx/);
  assert.match(downloadingHtml, /fgaa-boot-skip-automation/);

  // Error state: retry + route switch + skip ALL appear, with player-friendly labels
  autoComponentMod.useAutomationComponentStore.setState({
    bootPhase: 'error',
    bootError: '网络连接超时',
  });
  const errorHtml = renderWithProviders(React.createElement(appBootScreenMod.AppBootScreen));
  assert.match(errorHtml, /fgaa-boot-retry-automation/);
  assert.match(errorHtml, /fgaa-boot-toggle-automation-accel/);
  assert.match(errorHtml, /切换下载线路/);
  assert.match(errorHtml, /fgaa-boot-skip-automation/);
  assert.doesNotMatch(errorHtml, /gh-proxy\.com|MaaFramework \+ OCR|SHA-256/);

  // AutomationComponentPromptModal also uses player-friendly copy without technical jargon
  autoComponentMod.useAutomationComponentStore.setState({
    promptOpen: true,
    promptReason: null,
    busy: true,
    progress: {
      state: 'downloading',
      phase: 'downloading',
      currentFileId: 'det',
      currentFileLabel: 'det.onnx',
      currentRoute: 'gh-proxy.com',
      currentRouteThirdParty: true,
      downloadedBytes: 20 * 1024 * 1024,
      totalBytes: 85 * 1024 * 1024,
      speedBytesPerSec: 1_500_000,
      completedFiles: 1,
      totalFiles: 5,
      message: 'downloading det.onnx',
    },
  });
  const promptHtml = renderWithProviders(
    React.createElement(promptModalMod.AutomationComponentPromptModal, {
      onOpenSettings: () => {},
    }),
  );
  assert.match(promptHtml, /需要安装核心识别与运行组件/);
  assert.match(promptHtml, /官方发行包/);
  assert.match(promptHtml, /加速线路/);
  assert.doesNotMatch(promptHtml, /MaaFramework \+ OCR|SHA-256|gh-proxy\.com|极致精简版|det\.onnx/);
});

// ============================================================================
// H-P0-4: Compact dismissible RuntimeStatus, readable config name, prominent AI review on anomaly,
//         RunBreakdownFlameBar collapsed inside report, readable navigationDetails + copy JSON
// ============================================================================

test('H-P0-4: RuntimeStatus renders compact single-line bar with readable config name, collapses flame bar by default, and surfaces AI Review on anomaly', () => {
  battleStoreMod.useBattleStore.setState({
    library: {
      version: 1,
      entries: [
        {
          id: '11111111-2222-3333-4444-555555555555',
          data: { autoskill_name: '安条克 90++ 六加成', battle_config_server: 'Cn' },
        },
      ],
    },
  });

  const failedRun: RuntimeRun = {
    runId: 'run-uuid-999',
    taskId: '11111111-2222-3333-4444-555555555555',
    mode: 'Battle',
    nativeTaskId: 7,
    sequence: 4,
    status: 'failed',
    reason: 'navigation_resource_missing',
    details: {
      region: 'cn',
      questId: 94061636,
      phase: 3,
      evidence: 'terminal_map_fp_abc123',
      message: 'Wave 3 NP short',
      battle: {
        runs: 5,
        refills: 1,
        ceDrops: 0,
        withdraws: 1,
        totalTimeMs: 420_000,
        averageTimeMs: 84_000,
        minTurns: 3,
        maxTurns: 4,
        averageTurns: 3.2,
        materials: {},
      },
    },
    messages: [],
    incomplete: false,
  };

  appStoreMod.useAppStore.setState({ activeInstanceId: 'inst-rt' });
  runtimeStoreMod.useFgaaRuntimeStore.setState({
    instances: { 'inst-rt': [failedRun] },
  });

  // Default collapsed single-line state
  const collapsedHtml = renderWithProviders(React.createElement(runtimeStatusMod.RuntimeStatus));
  assert.match(collapsedHtml, /data-testid="runtime-status-display-name"[^>]*>安条克 90\+\+ 六加成</);
  assert.doesNotMatch(collapsedHtml, /11111111-2222-3333-4444-555555555555/);
  assert.match(collapsedHtml, /已完成 5 轮/);
  assert.match(collapsedHtml, /data-testid="runtime-status-ai-review-btn"/);
  assert.match(collapsedHtml, /AI 复盘/);
  assert.match(collapsedHtml, /data-testid="runtime-report-toggle-btn"/);
  assert.match(collapsedHtml, /aria-expanded="false"/);
  assert.match(collapsedHtml, /data-testid="runtime-status-dismiss-btn"/);
  // Flame bar and report panel MUST NOT be expanded on the home screen by default
  assert.doesNotMatch(collapsedHtml, /data-testid="runtime-run-report-panel"/);
  assert.doesNotMatch(collapsedHtml, /data-testid="fgaa-run-breakdown-flame-bar"/);

  // Expanded report state: contains BattleRunStatistics + AI actions + readable navigation summary + copy JSON button (no raw <pre> JSON dump)
  const expandedHtml = renderWithProviders(
    React.createElement(runtimeStatusMod.RuntimeStatus, { defaultReportExpanded: true }),
  );
  assert.match(expandedHtml, /data-testid="runtime-run-report-panel"/);
  assert.match(expandedHtml, /data-testid="fgaa-battle-run-statistics"/);
  assert.match(expandedHtml, /data-testid="fgaa-stats-ai-review-btn"/);
  assert.match(expandedHtml, /data-testid="fgaa-stats-ai-sync-plan-btn"/);
  assert.match(expandedHtml, /data-testid="runtime-navigation-diagnostic-summary"/);
  assert.match(expandedHtml, /data-testid="runtime-copy-nav-diagnostic-btn"/);
  assert.match(expandedHtml, /复制诊断 JSON/);
  assert.match(expandedHtml, /CN \/ #94061636 \/ P3/);
  assert.doesNotMatch(expandedHtml, /<pre[\s>]/);

  // Standalone BattleRunStatistics also defaults to collapsed (no flame bar outside disclosure)
  const standaloneStatsHtml = renderWithProviders(
    React.createElement(battleStatsMod.BattleRunStatistics, {
      value: failedRun.details!.battle,
      run: failedRun,
    }),
  );
  assert.match(standaloneStatsHtml, /data-testid="fgaa-battle-report-toggle"/);
  assert.match(standaloneStatsHtml, /aria-expanded="false"/);
  assert.doesNotMatch(standaloneStatsHtml, /data-testid="fgaa-battle-run-report-body"/);
  assert.doesNotMatch(standaloneStatsHtml, /data-testid="fgaa-flame-bar-loading"/);

  // Active running task keeps PauseControl visible, hides dismiss button, and hides anomaly AI Review CTA
  const activeRun: RuntimeRun = {
    runId: 'run-active-1',
    taskId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    mode: 'Battle',
    nativeTaskId: 12,
    sequence: 2,
    status: 'running',
    details: { battle: { runs: 2, withdraws: 0 } },
    messages: [],
    incomplete: false,
  };
  runtimeStoreMod.useFgaaRuntimeStore.setState({
    instances: { 'inst-rt': [activeRun] },
  });
  const activeHtml = renderWithProviders(React.createElement(runtimeStatusMod.RuntimeStatus));
  assert.doesNotMatch(activeHtml, /aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/);
  assert.match(activeHtml, /刷本/);
  assert.match(activeHtml, /暂停/);
  assert.match(activeHtml, /本局结束后停止/);
  assert.doesNotMatch(activeHtml, /data-testid="runtime-status-dismiss-btn"/);
  assert.doesNotMatch(activeHtml, /data-testid="runtime-status-ai-review-btn"/);

  // Navigation diagnostic summary produces valid JSON payload with readable summary
  const navDiag = runtimeStatusMod.buildNavigationDiagnosticSummary(failedRun, zhT);
  const parsedDiag = JSON.parse(navDiag.diagnosticJson) as Record<string, unknown>;
  assert.equal(parsedDiag.reason, 'navigation_resource_missing');
  assert.equal(parsedDiag.questId, 94061636);
  assert.equal(parsedDiag.phase, 3);
  assert.equal(navDiag.targetSummary, 'CN / #94061636 / P3');
});

// ============================================================================
// 5-Locale Synchronization & UI Design Guideline Compliance Checks
// ============================================================================

test('Wave 2 Home P0: all 5 locales are synchronized and edited components obey UI color rules', () => {
  const bundles = [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const;

  const requiredPaths = [
    'boot.phases.checking',
    'boot.phases.missing',
    'boot.phases.downloading',
    'boot.phases.compiling',
    'boot.phases.ready',
    'boot.phases.error',
    'boot.phases.skipped',
    'boot.phases.preparing',
    'boot.switchRoute',
    'taskGroups.farming',
    'taskGroups.utility',
    'taskPresets.battleDesc',
    'battleLauncherEmpty.hint',
    'battleLauncherEmpty.goToLibrary',
    'desktopConnection.serverLabel',
    'desktopConnection.selectServer',
    'onboarding.connectMessage',
    'runtimeExtra.viewReport',
    'runtimeExtra.hideReport',
    'runtimeExtra.dismissAria',
    'runtimeExtra.aiReviewShort',
    'runtimeExtra.copyDiagnosticJson',
    'runtimeExtra.diagnosticCopied',
  ];

  const getPath = (obj: Record<string, unknown>, path: string): unknown =>
    path.split('.').reduce<unknown>((acc, seg) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[seg] : undefined), obj);

  for (const [locale, bundle] of bundles) {
    for (const p of requiredPaths) {
      const val = getPath(bundle as unknown as Record<string, unknown>, p);
      assert.equal(typeof val, 'string', `Missing ${p} in ${locale}`);
      assert.ok((val as string).trim().length > 0, `Empty ${p} in ${locale}`);
    }
    // Check boot/prompt copy contains no raw gh-proxy.com or SHA-256 or MaaFramework + OCR
    assert.doesNotMatch(bundle.automationComponent.sectionTitle, /MaaFramework \+ OCR/);
    assert.doesNotMatch(bundle.automationComponent.promptTitle, /MaaFramework \+ OCR/);
    assert.doesNotMatch(bundle.automationComponent.upstreamSourceValue, /SHA-256/);
    assert.doesNotMatch(bundle.automationComponent.modeLabels.ghProxy, /gh-proxy\.com/);
    assert.doesNotMatch(bundle.boot.autoPhaseVerifying, /SHA-256/);
    assert.doesNotMatch(bundle.automationComponent.errors.required, /AUTOMATION_COMPONENT_REQUIRED/);
  }

  // UI guideline checks on our modified FGAA components: no hardcoded neutral colors or bg-accent text-white
  const checkedFiles = [
    'src/fgaa/BattleLauncher.tsx',
    'src/fgaa/AppBootScreen.tsx',
    'src/fgaa/AutomationComponentPromptModal.tsx',
    'src/fgaa/RuntimeStatus.tsx',
    'src/fgaa/BattleRunStatistics.tsx',
  ];
  for (const rel of checkedFiles) {
    const src = readFileSync(resolve(mxuRoot, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\bbg-white\b|\bbg-gray-\d+|\bbg-slate-\d+|\btext-gray-\d+|\bbg-accent\s+text-white\b/,
      `${rel} must use semantic MXU theme tokens and accent-action`,
    );
  }
});
