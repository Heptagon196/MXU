import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { createServer, type ViteDevServer } from 'vite';
import type { TFunction } from 'i18next';
import type { AiHostConfig, AiProviderConfig, AiRuntimeCapabilities } from '../../src/fgaa/ai/types';
import {
  CUSTOM_PROVIDER_PRESET_ID,
  createProviderFromPreset,
  getProviderPreset,
  lookupModelMetadata,
} from '../../src/fgaa/ai/modelCatalog';
import { IncidentRecorder } from '../../src/fgaa/ai/incidentRecorder';
import { globalDefaults } from '../../src/fgaa/globalSettings';
import type { RuntimeRun } from '../../src/fgaa/runtimeEvents';
import { coreUiZhCN } from '../../src/fgaa/locales/zh-CN/coreUi';
import { coreUiZhTW } from '../../src/fgaa/locales/zh-TW/coreUi';
import { coreUiEnUS } from '../../src/fgaa/locales/en-US/coreUi';
import { coreUiJaJP } from '../../src/fgaa/locales/ja-JP/coreUi';
import { coreUiKoKR } from '../../src/fgaa/locales/ko-KR/coreUi';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const repoRoot = resolve(mxuRoot, '../..');
const ALL_LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const;

let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let appStoreMod: typeof import('../../src/stores/appStore.ts');
let aiSettingsMod: typeof import('../../src/fgaa/ai/AiSettingsSection.tsx');
let appearanceMod: typeof import('../../src/components/settings/AppearanceSection.tsx');
let customAccentMod: typeof import('../../src/components/settings/CustomAccentModal.tsx');
let noticesMod: typeof import('../../src/fgaa/OpenSourceNotices.tsx');
let battleTraceMod: typeof import('../../src/fgaa/BattleTraceLogControl.tsx');
let globalSettingsPageMod: typeof import('../../src/fgaa/GlobalSettingsPage.tsx');
let logsPanelMod: typeof import('../../src/components/LogsPanel.tsx');
let incidentViewMod: typeof import('../../src/fgaa/ai/IncidentLogView.tsx');
let pauseControlMod: typeof import('../../src/fgaa/PauseControl.tsx');
let stopAfterRunMod: typeof import('../../src/fgaa/StopAfterRunControl.tsx');
let productShellMod: typeof import('../../src/fgaa/ProductShell.tsx');
let androidConnMod: typeof import('../../src/components/connection/AndroidNativeConnection.tsx');
let dashboardMod: typeof import('../../src/components/DashboardView.tsx');
let frameRateMod: typeof import('../../src/components/FrameRateSelector.tsx');
let zhT: TFunction<'fgaa'>;

function setMockWindow(props: Record<string, unknown> | undefined) {
  if (props === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
    return;
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { host: '', origin: '', port: '' },
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      ...props,
    },
  });
}

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: mxuI18n.default }, node));
}

before(async () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
  });
  setMockWindow({});

  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave4-settings-home-p2-${process.pid}`),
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
  await Promise.all(ALL_LOCALES.map((loc) => mxuI18n.ensureLocaleResourcesLoaded(loc)));
  await Promise.all(ALL_LOCALES.map((loc) => fgaaI18n.ensureFgaaLocaleLoaded(loc)));
  await mxuI18n.setLanguage('zh-CN');
  zhT = mxuI18n.default.getFixedT('zh-CN', 'fgaa') as TFunction<'fgaa'>;

  appStoreMod = await server.ssrLoadModule('/src/stores/appStore.ts');
  aiSettingsMod = await server.ssrLoadModule('/src/fgaa/ai/AiSettingsSection.tsx');
  appearanceMod = await server.ssrLoadModule('/src/components/settings/AppearanceSection.tsx');
  customAccentMod = await server.ssrLoadModule('/src/components/settings/CustomAccentModal.tsx');
  noticesMod = await server.ssrLoadModule('/src/fgaa/OpenSourceNotices.tsx');
  battleTraceMod = await server.ssrLoadModule('/src/fgaa/BattleTraceLogControl.tsx');
  globalSettingsPageMod = await server.ssrLoadModule('/src/fgaa/GlobalSettingsPage.tsx');
  logsPanelMod = await server.ssrLoadModule('/src/components/LogsPanel.tsx');
  incidentViewMod = await server.ssrLoadModule('/src/fgaa/ai/IncidentLogView.tsx');
  pauseControlMod = await server.ssrLoadModule('/src/fgaa/PauseControl.tsx');
  stopAfterRunMod = await server.ssrLoadModule('/src/fgaa/StopAfterRunControl.tsx');
  productShellMod = await server.ssrLoadModule('/src/fgaa/ProductShell.tsx');
  androidConnMod = await server.ssrLoadModule(
    '/src/components/connection/AndroidNativeConnection.tsx',
  );
  dashboardMod = await server.ssrLoadModule('/src/components/DashboardView.tsx');
  frameRateMod = await server.ssrLoadModule('/src/components/FrameRateSelector.tsx');
});

after(async () => {
  setMockWindow(undefined);
  await server?.close();
});

// ============================================================================
// S-P2-1: AiSettingsSection collapsible advanced API & localized capabilities
// ============================================================================

test('S-P2-1: AiSettingsSection folds baseUrl & contextWindow for built-in presets, auto-expands for custom/overrides, and maps credentialBackend & runtime jargon', () => {
  setMockWindow({});
  const deepseekPreset = getProviderPreset('deepseek');
  assert.ok(deepseekPreset, 'deepseek preset must exist');

  const builtinProvider = createProviderFromPreset(deepseekPreset, 0, 'DeepSeek');
  const defaultMeta = lookupModelMetadata(builtinProvider.model, deepseekPreset.id);

  // Pure helper behavior
  assert.equal(
    aiSettingsMod.shouldExpandProviderAdvancedApi(builtinProvider, deepseekPreset, defaultMeta)
      .shouldExpand,
    false,
    'Built-in preset without overrides should keep Advanced Endpoint Settings collapsed',
  );
  assert.equal(
    aiSettingsMod.shouldExpandProviderAdvancedApi(
      { ...builtinProvider, baseUrl: 'https://relay.example.com/v1' },
      deepseekPreset,
      defaultMeta,
    ).shouldExpand,
    true,
    'Built-in preset with custom baseUrl override should auto-expand',
  );
  assert.equal(
    aiSettingsMod.shouldExpandProviderAdvancedApi(
      { ...builtinProvider, contextWindowTokens: 32768 },
      deepseekPreset,
      defaultMeta,
    ).shouldExpand,
    true,
    'Built-in preset with custom contextWindow override should auto-expand',
  );

  const customProvider: AiProviderConfig = createProviderFromPreset(null, 1, '我的中转站');
  assert.equal(customProvider.presetId, CUSTOM_PROVIDER_PRESET_ID);
  assert.equal(
    aiSettingsMod.shouldExpandProviderAdvancedApi(customProvider, null, null).shouldExpand,
    true,
    'Custom provider must expand Advanced Endpoint Settings by default',
  );

  const baseConfig: AiHostConfig = {
    version: 1,
    enabled: true,
    providers: [builtinProvider, customProvider],
    plannerModel: { providerId: builtinProvider.id, model: builtinProvider.model },
    executorModel: null,
    maxToolRounds: 20,
    maxSimulationsPerRequest: 320,
    autoCompactionEnabled: true,
    defaultContextWindowTokens: 65536,
    enableExternalMcp: false,
  };

  // 1. Built-in preset: collapsed Advanced Endpoint Settings hides POST endpoint and context window input
  const builtinHtml = renderWithI18n(
    React.createElement(aiSettingsMod.AiSettingsSection, {
      initialConfigForTest: baseConfig,
      initialSubViewForTest: 'provider',
      initialSelectedProviderIdForTest: builtinProvider.id,
    }),
  );
  assert.match(
    builtinHtml,
    /data-testid="ai-provider-advanced-api-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.match(builtinHtml, /高级接口参数/);
  assert.doesNotMatch(builtinHtml, /data-testid="ai-provider-resolved-endpoint"/);
  assert.doesNotMatch(builtinHtml, /data-testid="ai-provider-context-window-input"/);
  assert.doesNotMatch(builtinHtml, /上下文窗口覆盖 \(tokens\)/);

  // 2. Custom provider: expanded by default with baseUrl, POST endpoint preview, and context window override
  const customHtml = renderWithI18n(
    React.createElement(aiSettingsMod.AiSettingsSection, {
      initialConfigForTest: baseConfig,
      initialSubViewForTest: 'provider',
      initialSelectedProviderIdForTest: customProvider.id,
    }),
  );
  assert.match(
    customHtml,
    /data-testid="ai-provider-advanced-api-card"[^>]*>[\s\S]*?aria-expanded="true"/,
  );
  assert.match(customHtml, /data-testid="ai-provider-base-url-input"/);
  assert.match(customHtml, /data-testid="ai-provider-resolved-endpoint"[^>]*>POST https:\/\//);
  assert.match(customHtml, /data-testid="ai-provider-context-window-input"/);

  // 3. Advanced subview: maps credentialBackend to Chinese, uses plain status, folds Pi Core / raw backend ID into diagnostics
  const sampleCaps: AiRuntimeCapabilities = {
    platform: 'windows',
    piCoreVersion: '1.2.3',
    credentialBackend: 'windows_credential_manager',
    foregroundPiReady: true,
    backgroundHeadlessPiReady: false,
    backgroundStatusReason: 'not_supported',
    hostProxyTransport: true,
  };
  const advancedCollapsedHtml = renderWithI18n(
    React.createElement(aiSettingsMod.AiSettingsSection, {
      initialConfigForTest: baseConfig,
      initialCapsForTest: sampleCaps,
      initialSubViewForTest: 'advanced',
    }),
  );
  assert.match(advancedCollapsedHtml, /运行状态与凭据保护/);
  assert.match(advancedCollapsedHtml, /Windows 系统凭据库（本地加密）/);
  assert.match(advancedCollapsedHtml, /前台对话、本地恢复与错误报告正常可用/);
  assert.match(
    advancedCollapsedHtml,
    /data-testid="ai-runtime-diagnostics-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.doesNotMatch(advancedCollapsedHtml, /运行容器能力/);
  assert.doesNotMatch(advancedCollapsedHtml, /Pi Core/);
  assert.doesNotMatch(advancedCollapsedHtml, /后台无界面 AI/);
  assert.doesNotMatch(advancedCollapsedHtml, /宿主代理/);
  assert.doesNotMatch(advancedCollapsedHtml, /windows_credential_manager/);

  // Expanded diagnostics reveals full technical details
  const advancedExpandedHtml = renderWithI18n(
    React.createElement(aiSettingsMod.AiSettingsSection, {
      initialConfigForTest: baseConfig,
      initialCapsForTest: sampleCaps,
      initialSubViewForTest: 'advanced',
      defaultDiagnosticsOpenForTest: true,
    }),
  );
  assert.match(advancedExpandedHtml, /data-testid="ai-runtime-diagnostics-panel"/);
  assert.match(advancedExpandedHtml, /Windows 桌面端/);
  assert.match(advancedExpandedHtml, /Pi Core 1\.2\.3/);
  assert.match(advancedExpandedHtml, /windows_credential_manager/);

  // All known credentialBackend tokens map cleanly
  assert.equal(
    aiSettingsMod.formatCredentialBackendLabel('android_private_host_vault', zhT),
    'Android 应用私密存储（仅本机）',
  );
  assert.equal(
    aiSettingsMod.formatCredentialBackendLabel('host_private_vault', zhT),
    '本机私密凭据存储',
  );
  assert.equal(
    aiSettingsMod.formatCredentialBackendLabel('none', zhT),
    '仅当前会话临时保存（预览模式）',
  );
});

// ============================================================================
// S-P2-2: AppearanceSection & CustomAccentModal progressive disclosure
// ============================================================================

test('S-P2-2: AppearanceSection hides reduced motion toggle on default skin and shows it on themed skins; CustomAccentModal folds 3 derived pickers', () => {
  setMockWindow({});

  // Default skin hides reduced motion toggle
  appStoreMod.useAppStore.setState({ skinId: 'default', skinReducedMotion: false });
  const defaultSkinHtml = renderWithI18n(
    React.createElement(appearanceMod.AppearanceSection, {
      onOpenCreateAccentModal: () => {},
      onOpenEditAccentModal: () => {},
      onDeleteAccent: () => {},
    }),
  );
  assert.doesNotMatch(defaultSkinHtml, /data-testid="skin-reduced-motion-row"/);
  assert.doesNotMatch(defaultSkinHtml, /减少皮肤动效/);

  // Themed skin shows reduced motion toggle and preview
  appStoreMod.useAppStore.setState({ skinId: 'deepseek', skinReducedMotion: false });
  const themedSkinHtml = renderWithI18n(
    React.createElement(appearanceMod.AppearanceSection, {
      onOpenCreateAccentModal: () => {},
      onOpenEditAccentModal: () => {},
      onDeleteAccent: () => {},
    }),
  );
  assert.match(themedSkinHtml, /data-testid="skin-reduced-motion-row"/);
  assert.match(themedSkinHtml, /减少皮肤动效/);
  assert.match(themedSkinHtml, /皮肤预览/);
  appStoreMod.useAppStore.setState({ skinId: 'default' });

  // CustomAccentModal collapsed by default: shows Name + Main Color + Live Preview only
  const modalCollapsedHtml = renderWithI18n(
    React.createElement(customAccentMod.CustomAccentModal, {
      isOpen: true,
      editingAccent: null,
      onClose: () => {},
      onSave: () => {},
    }),
  );
  assert.match(modalCollapsedHtml, /主色/);
  assert.match(modalCollapsedHtml, /预览效果/);
  assert.match(modalCollapsedHtml, /主要按钮/);
  assert.match(
    modalCollapsedHtml,
    /data-testid="custom-accent-derived-toggle"[^>]*aria-expanded="false"/,
  );
  assert.match(modalCollapsedHtml, /自定义衍生色/);
  assert.doesNotMatch(modalCollapsedHtml, /data-testid="custom-accent-derived-panel"/);
  assert.doesNotMatch(modalCollapsedHtml, />悬停色</);

  // Expanded reveals all 3 derived pickers so all 4 colors stay independently adjustable
  const modalExpandedHtml = renderWithI18n(
    React.createElement(customAccentMod.CustomAccentModal, {
      isOpen: true,
      editingAccent: null,
      onClose: () => {},
      onSave: () => {},
      defaultDerivedOpenForTest: true,
    }),
  );
  assert.match(modalExpandedHtml, /data-testid="custom-accent-derived-panel"/);
  assert.match(modalExpandedHtml, />悬停色</);
  assert.match(modalExpandedHtml, />浅色背景</);
  assert.match(modalExpandedHtml, />深色背景</);
});

// ============================================================================
// S-P2-3: OpenSourceNotices hides 64-char SHA-256 hashes behind disclosure
// ============================================================================

test('S-P2-3: OpenSourceNotices hides 64-char SHA-256 and upstream hash by default while preserving them on expand & in export catalog', () => {
  const deliveredHash = 'a'.repeat(64);
  const upstreamHash = 'b'.repeat(64);
  const sampleCatalog = {
    schemaVersion: 1,
    entries: [
      {
        name: 'maa-framework',
        version: '6.1.0',
        declaredLicense: 'LGPL-3.0-only',
        source: 'https://github.com/MaaXYZ/MaaFramework',
        artifactSha256: deliveredHash,
        provenance: {
          trimmed: true,
          originalArtifactSha256: upstreamHash,
          deliveredArtifactSha256: deliveredHash,
        },
        texts: [{ name: 'LICENSE', text: 'Copyright (c) MaaXYZ contributors' }],
      },
    ],
  };

  // Default expanded notices panel hides raw 64-char SHA-256 hashes
  const collapsedHashHtml = renderWithI18n(
    React.createElement(noticesMod.OpenSourceNotices, {
      initialCatalogForTest: sampleCatalog,
      defaultOpenForTest: true,
    }),
  );
  assert.match(collapsedHashHtml, /maa-framework 6\.1\.0/);
  assert.match(collapsedHashHtml, /LGPL-3\.0-only/);
  assert.match(collapsedHashHtml, /Copyright \(c\) MaaXYZ contributors/);
  assert.match(collapsedHashHtml, /导出完整声明 JSON/);
  assert.match(
    collapsedHashHtml,
    /data-testid="notice-hash-toggle"[^>]*aria-expanded="false"/,
  );
  assert.doesNotMatch(collapsedHashHtml, /data-testid="notice-hash-content"/);
  assert.doesNotMatch(collapsedHashHtml, new RegExp(deliveredHash));
  assert.doesNotMatch(collapsedHashHtml, new RegExp(upstreamHash));

  // Expanding verification details shows both delivered & upstream hashes
  const expandedHashHtml = renderWithI18n(
    React.createElement(noticesMod.OpenSourceNotices, {
      initialCatalogForTest: sampleCatalog,
      defaultOpenForTest: true,
      defaultExpandedHashesForTest: true,
    }),
  );
  assert.match(expandedHashHtml, /data-testid="notice-hash-content"/);
  assert.match(expandedHashHtml, new RegExp(deliveredHash));
  assert.match(expandedHashHtml, new RegExp(upstreamHash));
});

// ============================================================================
// S-P2-4: BattleTraceLogControl compact idle state when debug_mode off & 0 B
// ============================================================================

test('S-P2-4: BattleTraceLogControl collapses to compact single-line row when debug_mode is off and 0 B, and expands when debug_mode is on or data exists', () => {
  setMockWindow({});
  const emptyStats = {
    directory: 'C:/FGAA/logs/battle-trace',
    traceFileCount: 0,
    screenshotCount: 0,
    totalBytes: 0,
    usingCustomDirectory: false,
  };
  const populatedStats = {
    ...emptyStats,
    traceFileCount: 3,
    screenshotCount: 12,
    totalBytes: 2_500_000,
  };

  // 1. debugMode=false & 0 B -> compact single-line hint, no 384 MiB wall or 3 buttons
  const compactHtml = renderWithI18n(
    React.createElement(battleTraceMod.BattleTraceLogControl, {
      debugMode: false,
      forceNativeForTest: true,
      initialStatsForTest: emptyStats,
    }),
  );
  assert.match(compactHtml, /data-testid="battle-trace-compact-row"/);
  assert.match(compactHtml, /未开启调试 · 当前无日志（0 B）/);
  assert.doesNotMatch(compactHtml, /384 MiB/);
  assert.doesNotMatch(compactHtml, /data-testid="battle-trace-choose-dir-btn"/);
  assert.doesNotMatch(compactHtml, /data-testid="battle-trace-refresh-btn"/);
  assert.doesNotMatch(compactHtml, /data-testid="battle-trace-clear-btn"/);

  // 2. debugMode=true & 0 B -> expands full controls
  const debugOnHtml = renderWithI18n(
    React.createElement(battleTraceMod.BattleTraceLogControl, {
      debugMode: true,
      forceNativeForTest: true,
      initialStatsForTest: emptyStats,
    }),
  );
  assert.doesNotMatch(debugOnHtml, /data-testid="battle-trace-compact-row"/);
  assert.match(debugOnHtml, /data-testid="battle-trace-log-control"/);
  assert.match(debugOnHtml, /data-testid="battle-trace-choose-dir-btn"/);
  assert.match(debugOnHtml, /data-testid="battle-trace-clear-btn"/);

  // 3. debugMode=false & hasData=true -> expands full controls so user can inspect & clean up existing logs
  const withDataHtml = renderWithI18n(
    React.createElement(battleTraceMod.BattleTraceLogControl, {
      debugMode: false,
      forceNativeForTest: true,
      initialStatsForTest: populatedStats,
    }),
  );
  assert.match(withDataHtml, /data-testid="battle-trace-log-control"/);
  assert.match(withDataHtml, /日志文件 3 个/);
  assert.match(withDataHtml, /data-testid="battle-trace-clear-btn"/);

  // 4. GlobalSettingsPage passes debug_mode down to BattleTraceLogControl
  const advDefaultHtml = renderWithI18n(
    React.createElement(globalSettingsPageMod.GlobalSettingsPage, {
      initialSubViewForTest: 'advanced',
      valuesOverrideForTest: { ...globalDefaults, debug_mode: false },
    }),
  );
  assert.match(advDefaultHtml, /data-testid="battle-trace-compact-row"/);

  const advDebugOnHtml = renderWithI18n(
    React.createElement(globalSettingsPageMod.GlobalSettingsPage, {
      initialSubViewForTest: 'advanced',
      valuesOverrideForTest: { ...globalDefaults, debug_mode: true },
    }),
  );
  assert.match(advDebugOnHtml, /data-testid="battle-trace-log-control"/);
});

// ============================================================================
// H-P2-1: LogsPanel merges Incidents tab into History filter & IncidentLogView localizes codes
// ============================================================================

test('H-P2-1: LogsPanel slims to 2 tabs with Anomalies filter pill; IncidentLogView translates anomaly codes/actions and folds raw timeline', () => {
  setMockWindow({});
  appStoreMod.useAppStore.setState({
    instances: [{ id: 'inst-logs', name: '国服主号', selectedTasks: [] }] as never,
    activeInstanceId: 'inst-logs',
  });

  // 1. LogsPanel has only 2 tabs (no activity-tab-incidents)
  const logsTabHtml = renderWithI18n(React.createElement(logsPanelMod.LogsPanel, { active: true }));
  assert.match(logsTabHtml, /id="activity-tab-logs"/);
  assert.match(logsTabHtml, /id="activity-tab-history"/);
  assert.doesNotMatch(logsTabHtml, /id="activity-tab-incidents"/);
  assert.doesNotMatch(logsTabHtml, />中断记录</);

  // 2. History tab shows filter pills (全部记录 / 仅看异常)
  const historyAllHtml = renderWithI18n(
    React.createElement(logsPanelMod.LogsPanel, {
      active: true,
      initialViewForTest: 'history',
      defaultHistoryOnlyAnomaliesForTest: false,
    }),
  );
  assert.match(historyAllHtml, /data-testid="logs-history-filter-bar"/);
  assert.match(historyAllHtml, /data-testid="logs-history-all-filter"[^>]*aria-pressed="true"/);
  assert.match(
    historyAllHtml,
    /data-testid="logs-history-anomalies-filter"[^>]*aria-pressed="false"/,
  );
  assert.match(historyAllHtml, /仅看异常/);

  // 3. Activating 仅看异常 renders IncidentLogView
  const historyAnomaliesHtml = renderWithI18n(
    React.createElement(logsPanelMod.LogsPanel, {
      active: true,
      initialViewForTest: 'history',
      defaultHistoryOnlyAnomaliesForTest: true,
    }),
  );
  assert.match(
    historyAnomaliesHtml,
    /data-testid="logs-history-anomalies-filter"[^>]*aria-pressed="true"/,
  );
  assert.match(historyAnomaliesHtml, /暂无刷本中断记录/);

  // 4. IncidentLogView formats runtime.reasons.* & incidentExtra codes cleanly and folds raw timeline
  assert.equal(incidentViewMod.formatIncidentAnomalyCode('inventory_full', zhT), '背包已满');
  assert.equal(incidentViewMod.formatIncidentAnomalyCode('AP_EXHAUSTED', zhT), '体力已耗尽');
  assert.equal(
    incidentViewMod.formatIncidentAnomalyCode('NETWORK_RETRY_DIALOG', zhT),
    '网络连接弹窗重试',
  );
  assert.equal(incidentViewMod.formatIncidentAnomalyCode('ADB_LOST', zhT), '设备连接已断开');
  assert.equal(
    incidentViewMod.formatIncidentStepOrAction('battle_wave2_click_card', zhT),
    '第 2 波战斗操作',
  );
  assert.equal(
    incidentViewMod.formatIncidentStepOrAction('game.click:btn_retry', zhT),
    '点击安全目标',
  );
  assert.equal(incidentViewMod.formatIncidentStepOrAction('finalize', zhT), '结束处理与交接');

  const recorder = new IncidentRecorder();
  const inc = recorder.openIncident({
    runId: 'run-p2',
    platform: 'android',
    connectionMode: 'SHIZUKU',
    module: 'battle',
    region: 'CN',
    aiRecoveryEnabled: true,
    firstAnomalyCode: 'NETWORK_RETRY_DIALOG',
    firstAnomalyStep: 'battle_wave2_click_card',
    lastConfirmedStep: 'battle_run_7_settled',
    targetGoalSummary: '10 场冬木 X-A',
    progressAtInterrupt: '7/10',
    observedDetail: '出现网络重试弹窗',
  });
  recorder.appendRecoveryAttempt(inc.incidentId, {
    relativeMs: 1200,
    timestamp: new Date().toISOString(),
    phase: 'recovery',
    actor: 'ai_recovery',
    actionId: 'game.click:btn_retry',
    expected: '弹窗关闭',
    observed: '已点击重试按钮',
    outcome: 'recovered',
  });
  const stored = recorder.listIncidents();

  // Collapsed details: readable Chinese headline & stage, ZERO raw NETWORK_RETRY_DIALOG / [E01] / game.click
  const collapsedIncHtml = renderWithI18n(
    React.createElement(incidentViewMod.IncidentLogView, {
      incidentsOverrideForTest: stored,
      defaultDetailsOpenForTest: false,
    }),
  );
  assert.match(
    collapsedIncHtml,
    /data-testid="incident-anomaly-headline"[^>]*>网络连接弹窗重试</,
  );
  assert.match(
    collapsedIncHtml,
    /data-testid="incident-anomaly-stage"[^>]*>发生环节：第 2 波战斗操作</,
  );
  assert.match(collapsedIncHtml, /生成脱敏错误报告/);
  assert.match(
    collapsedIncHtml,
    /data-testid="incident-details-toggle"[^>]*aria-expanded="false"/,
  );
  assert.doesNotMatch(collapsedIncHtml, /data-testid="incident-details-panel"/);
  assert.doesNotMatch(collapsedIncHtml, /NETWORK_RETRY_DIALOG/);
  assert.doesNotMatch(collapsedIncHtml, /battle_wave2_click_card/);
  assert.doesNotMatch(collapsedIncHtml, /game\.click:btn_retry/);
  assert.doesNotMatch(collapsedIncHtml, /\[E01/);

  // Expanded details: exposes raw code, timeline with eventId/actionId & localized actor/action
  const expandedIncHtml = renderWithI18n(
    React.createElement(incidentViewMod.IncidentLogView, {
      incidentsOverrideForTest: stored,
      defaultDetailsOpenForTest: true,
    }),
  );
  assert.match(expandedIncHtml, /data-testid="incident-details-panel"/);
  assert.match(expandedIncHtml, /NETWORK_RETRY_DIALOG/);
  assert.match(expandedIncHtml, /battle_wave2_click_card/);
  assert.match(expandedIncHtml, /game\.click:btn_retry/);
  assert.match(expandedIncHtml, /AI 恢复 · 点击安全目标/);
});

// ============================================================================
// H-P2-2: Strip AUTOMATION_COMPONENT_REQUIRED prefix & Pause/StopAfterRun icons + badges
// ============================================================================

test('H-P2-2: formatUserFacingHostError strips machine prefix and PauseControl / StopAfterRunControl render icons & highlighted active states', () => {
  assert.equal(
    productShellMod.formatUserFacingHostError(
      'AUTOMATION_COMPONENT_REQUIRED: 尚未安装自动化组件（MaaFramework + OCR）',
    ),
    '尚未安装自动化组件（MaaFramework + OCR）',
  );
  assert.equal(productShellMod.formatUserFacingHostError(null), '');

  const runningRun: RuntimeRun = {
    runId: 'run-ctrl-1',
    taskId: 'battle-1',
    mode: 'Battle',
    nativeTaskId: 42,
    sequence: 1,
    status: 'running',
    stopAfterRun: false,
    messages: [],
    incomplete: false,
  };
  const runningHtml = renderWithI18n(
    React.createElement(pauseControlMod.PauseControl, {
      instanceId: 'inst-1',
      run: runningRun,
    }),
  );
  assert.match(runningHtml, /data-testid="runtime-pause-btn"[^>]*aria-pressed="false"/);
  assert.match(runningHtml, /data-testid="runtime-stop-after-run-btn"[^>]*aria-pressed="false"/);
  assert.match(runningHtml, /<svg\b/);
  assert.doesNotMatch(runningHtml, /data-testid="runtime-paused-badge"/);
  assert.doesNotMatch(runningHtml, /data-testid="runtime-stop-after-run-badge"/);

  const pausedArmedRun: RuntimeRun = {
    ...runningRun,
    status: 'paused',
    stopAfterRun: true,
  };
  const pausedArmedHtml = renderWithI18n(
    React.createElement(pauseControlMod.PauseControl, {
      instanceId: 'inst-1',
      run: pausedArmedRun,
    }),
  );
  assert.match(pausedArmedHtml, /data-testid="runtime-pause-btn"[^>]*aria-pressed="true"/);
  assert.match(pausedArmedHtml, /accent-action/);
  assert.match(pausedArmedHtml, /data-testid="runtime-paused-badge"[^>]*>已暂停</);
  assert.match(pausedArmedHtml, /data-testid="runtime-stop-after-run-btn"[^>]*aria-pressed="true"/);
  assert.match(pausedArmedHtml, /bg-amber-500\/15/);
  assert.match(pausedArmedHtml, /data-testid="runtime-stop-after-run-badge"[^>]*>已预约</);

  const standaloneStopHtml = renderWithI18n(
    React.createElement(stopAfterRunMod.StopAfterRunControl, {
      instanceId: 'inst-1',
      run: pausedArmedRun,
    }),
  );
  assert.match(standaloneStopHtml, /取消本局结束后停止/);
  assert.match(standaloneStopHtml, /data-testid="runtime-stop-after-run-badge"/);
});

// ============================================================================
// H-P2-3: ProductShell drawer labels/deduplication & AndroidNativeConnection tapToConnect CTA
// ============================================================================

test('H-P2-3: ProductShell mobile drawer uses plain labels without duplicates, and AndroidNativeConnection enables tapToConnect accent capsule', () => {
  const shellSrc = readFileSync(resolve(mxuRoot, 'src/fgaa/ProductShell.tsx'), 'utf8');
  // Duplicate items overlapping bottom tabs & AI top bar are removed from drawer workspace group
  assert.doesNotMatch(shellSrc, /id="fgaa-drawer-automation"/);
  assert.doesNotMatch(shellSrc, /id="fgaa-drawer-ai-chat"/);
  assert.doesNotMatch(shellSrc, /id="fgaa-drawer-ai-history"/);
  assert.doesNotMatch(shellSrc, /id="fgaa-drawer-ai-skills"/);
  // Concise unique shortcuts remain with updated plain-language label key
  assert.match(shellSrc, /id="fgaa-drawer-ai-new-chat"/);
  assert.match(shellSrc, /id="fgaa-drawer-schedule"/);
  assert.match(shellSrc, /id="fgaa-drawer-ai-tasks"/);
  assert.match(shellSrc, /t\('mobileShell\.backgroundProgress'\)/);

  // AndroidNativeConnection disconnected state shows tapToConnect soft-accent capsule
  setMockWindow({ __FGAA_ANDROID__: true });
  const connHtml = renderWithI18n(
    React.createElement(androidConnMod.AndroidNativeConnection, {
      instanceId: 'inst-android',
      running: false,
    }),
  );
  assert.match(
    connHtml,
    /data-testid="android-connection-capsule"[^>]*data-cta="tap-to-connect"/,
  );
  assert.match(connHtml, /bg-accent\/12/);
  assert.match(connHtml, /data-testid="connection-capsule-status"[^>]*>点此一键连接</);
  setMockWindow({});
});

// ============================================================================
// H-P2-4: DashboardView top bar convergence & FrameRateSelector compact hint
// ============================================================================

test('H-P2-4: DashboardView removes alignment buttons, folds zoom & FPS into View Options popover, and FrameRateSelector compact shows non-farming-speed hint', () => {
  setMockWindow({});
  appStoreMod.useAppStore.setState({
    instances: [{ id: 'inst-1', name: '国服主号', selectedTasks: [] }] as never,
    activeInstanceId: 'inst-1',
    screenshotFrameRate: '5',
  });

  // Compact FrameRateSelector includes explicit non-farming-speed hint
  const compactFpsHtml = renderWithI18n(
    React.createElement(frameRateMod.FrameRateSelector, { compact: true }),
  );
  assert.match(compactFpsHtml, /data-testid="frame-rate-compact-hint"/);
  assert.match(compactFpsHtml, /仅影响画面预览流畅度，不影响刷本速度/);

  // DashboardView default: no alignment buttons, centered grid, collapsed View Options menu
  const dashCollapsedHtml = renderWithI18n(
    React.createElement(dashboardMod.DashboardView, { automationVisible: true }),
  );
  assert.doesNotMatch(dashCollapsedHtml, /靠左排列|居中排列|靠右排列/);
  assert.match(dashCollapsedHtml, /justify-center/);
  assert.match(
    dashCollapsedHtml,
    /data-testid="dashboard-view-options-btn"[^>]*aria-expanded="false"/,
  );
  assert.match(dashCollapsedHtml, /视图选项/);
  assert.doesNotMatch(dashCollapsedHtml, /data-testid="dashboard-view-options-popover"/);

  // Expanded View Options popover exposes zoom controls + compact FrameRateSelector with hint
  const dashExpandedHtml = renderWithI18n(
    React.createElement(dashboardMod.DashboardView, {
      automationVisible: true,
      defaultViewOptionsOpenForTest: true,
    }),
  );
  assert.match(dashExpandedHtml, /data-testid="dashboard-view-options-popover"/);
  assert.match(dashExpandedHtml, /data-testid="dashboard-zoom-out-btn"/);
  assert.match(dashExpandedHtml, /data-testid="dashboard-zoom-in-btn"/);
  assert.match(dashExpandedHtml, /data-testid="dashboard-zoom-value"[^>]*>100%</);
  assert.match(dashExpandedHtml, /data-testid="frame-rate-selector-compact"/);
  assert.match(dashExpandedHtml, /仅影响画面预览流畅度，不影响刷本速度/);
});

// ============================================================================
// 5-Locale Parity, i18n Resource Sync & UI Design Guideline Guardrails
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

test('Wave 4 Settings & Home P2: 5-locale parity, zero AUTOMATION_COMPONENT_REQUIRED in locales, synced i18n JSON, and strict theme-token compliance', async () => {
  const coreBundles = [
    ['zh-CN', coreUiZhCN],
    ['zh-TW', coreUiZhTW],
    ['en-US', coreUiEnUS],
    ['ja-JP', coreUiJaJP],
    ['ko-KR', coreUiKoKR],
  ] as const;

  const baseKeys = collectKeys(coreUiZhCN);
  for (const [locale, bundle] of coreBundles) {
    assert.deepEqual(collectKeys(bundle), baseKeys, `coreUi key mismatch in ${locale}`);
    assert.equal(
      JSON.stringify(bundle).includes('AUTOMATION_COMPONENT_REQUIRED'),
      false,
      `${locale}/coreUi.ts must not contain raw AUTOMATION_COMPONENT_REQUIRED`,
    );
  }

  const requiredFgaaKeys = [
    'mobileShell.chaldeaEngine',
    'mobileShell.backgroundProgress',
    'globals.battleTrace.compactIdleHint',
    'logsExtra.historyFilterAll',
    'logsExtra.historyFilterAnomalies',
    'logsExtra.historyFilterAria',
    'noticesExtra.verificationDetails',
    'runtimeExtra.stopAfterRunArmedBadge',
    'aiSettingsExtra.advancedApiTitle',
    'aiSettingsExtra.runtimeStatusTitle',
    'aiSettingsExtra.diagnosticsTitle',
    'aiSettingsExtra.credentialBackends.windows_credential_manager',
    'aiSettingsExtra.credentialBackends.android_private_host_vault',
    'aiSettingsExtra.credentialBackends.host_private_vault',
    'aiSettingsExtra.credentialBackends.none',
    'incidentExtra.anomalyLocation',
    'incidentExtra.detailsToggleShow',
    'incidentExtra.anomalyCodes.network_retry_dialog',
    'incidentExtra.actions.game_click',
  ];
  const requiredBaseKeys = [
    'settings.accentDerivedColors',
    'settings.accentDerivedAutoHint',
    'screenshot.frameRate.compactHint',
    'dashboard.viewOptions',
    'dashboard.zoomLabel',
    'dashboard.zoomReset',
  ];

  for (const locale of ALL_LOCALES) {
    await mxuI18n.setLanguage(locale);
    for (const key of requiredFgaaKeys) {
      const val = mxuI18n.default.t(key, { ns: 'fgaa', step: 'X', code: 'Y', wave: 1, run: 1 });
      assert.ok(val && val !== key, `${locale}: missing fgaa key ${key}`);
    }
    const chaldeaLabel = mxuI18n.default.t('mobileShell.chaldeaEngine', { ns: 'fgaa' });
    assert.doesNotMatch(chaldeaLabel, /子引擎|Sub-Engine|サブエンジン|서브 엔진/);

    for (const key of requiredBaseKeys) {
      const val = mxuI18n.default.t(key);
      assert.ok(val && val !== key, `${locale}: missing base key ${key}`);
    }

    // Verify synced resources/mxu/i18n/<locale>.json matches mobileShell updates
    const exportedJson = JSON.parse(
      readFileSync(resolve(repoRoot, `resources/mxu/i18n/${locale}.json`), 'utf8'),
    ) as Record<string, string>;
    assert.equal(exportedJson['mobileShell.chaldeaEngine'], chaldeaLabel);
    assert.equal(
      exportedJson['mobileShell.backgroundProgress'],
      mxuI18n.default.t('mobileShell.backgroundProgress', { ns: 'fgaa' }),
    );
  }
  await mxuI18n.setLanguage('zh-CN');

  // UI Design Guidelines: zero hardcoded neutral colors or bg-accent text-white
  const modifiedUiFiles = [
    'src/fgaa/ai/AiSettingsSection.tsx',
    'src/components/settings/AppearanceSection.tsx',
    'src/components/settings/CustomAccentModal.tsx',
    'src/fgaa/OpenSourceNotices.tsx',
    'src/fgaa/BattleTraceLogControl.tsx',
    'src/fgaa/GlobalSettingsPage.tsx',
    'src/components/LogsPanel.tsx',
    'src/fgaa/ai/IncidentLogView.tsx',
    'src/fgaa/PauseControl.tsx',
    'src/fgaa/StopAfterRunControl.tsx',
    'src/fgaa/ProductShell.tsx',
    'src/components/connection/AndroidNativeConnection.tsx',
    'src/components/DashboardView.tsx',
    'src/components/FrameRateSelector.tsx',
  ];
  const forbidden = [
    /\bbg-white\b/,
    /\bbg-gray-\d+/,
    /\bbg-slate-\d+/,
    /\btext-gray-\d+/,
    /\btext-slate-\d+/,
    /\bbg-accent\s+text-white\b/,
    /\btext-white\s+bg-accent\b/,
  ];
  for (const rel of modifiedUiFiles) {
    const src = readFileSync(resolve(mxuRoot, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.doesNotMatch(src, pattern, `${rel} violated UI theme token rule (${pattern})`);
    }
  }
});
