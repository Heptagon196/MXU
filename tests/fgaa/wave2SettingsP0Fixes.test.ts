import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { captureHealthStates } from '../../src/fgaa/androidRuntimeDiagnostics.ts';

const mxuRoot = fileURLToPath(new URL('../..', import.meta.url));
const ALL_LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const;
const ALL_RECOVERY_ACTIONS = [
  'NONE',
  'REGRANT_PERMISSION',
  'RECONNECT_SERVICE',
  'RELAUNCH_GAME',
  'REBUILD_CAPTURE',
] as const;

let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let settingsPageMod: typeof import('../../src/components/SettingsPage.tsx');
let productSettingsMod: typeof import('../../src/fgaa/ProductSettingsPage.tsx');
let webServerMod: typeof import('../../src/components/settings/WebServerSection.tsx');
let runtimePanelMod: typeof import('../../src/fgaa/AndroidRuntimeStatusPanel.tsx');
let autoCompMod: typeof import('../../src/fgaa/AutomationComponentPanel.tsx');
let autoCompStoreMod: typeof import('../../src/fgaa/automationComponent.ts');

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

before(async () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  setMockWindow({});

  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave2-settings-p0-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    appType: 'custom',
  });

  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  await Promise.all(ALL_LOCALES.map((loc) => fgaaI18n.ensureFgaaLocaleLoaded(loc)));
  await mxuI18n.setLanguage('zh-CN');

  settingsPageMod = await server.ssrLoadModule('/src/components/SettingsPage.tsx');
  productSettingsMod = await server.ssrLoadModule('/src/fgaa/ProductSettingsPage.tsx');
  webServerMod = await server.ssrLoadModule('/src/components/settings/WebServerSection.tsx');
  runtimePanelMod = await server.ssrLoadModule('/src/fgaa/AndroidRuntimeStatusPanel.tsx');
  autoCompMod = await server.ssrLoadModule('/src/fgaa/AutomationComponentPanel.tsx');
  autoCompStoreMod = await server.ssrLoadModule('/src/fgaa/automationComponent.ts');
});

after(async () => {
  setMockWindow(undefined);
  await server?.close();
});

test('S-P0-1: Top-level settings converge to 8 items on both desktop and Android, eliminate top-level Web Server/Privacy/Hotkeys, and preserve deep-link routing', () => {
  // Desktop mode: 8 top-level categories in left nav rail
  setMockWindow({});
  const desktopHtml = renderToStaticMarkup(
    createElement(productSettingsMod.ProductSettingsPage, { active: true, onClose: () => {} }),
  );
  const desktopNavMatch = desktopHtml.match(/<nav id="settings-nav"[\s\S]*?<\/nav>/);
  assert.ok(desktopNavMatch, 'Desktop left category rail should render');
  const desktopButtons = [...desktopNavMatch[0].matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)];
  assert.equal(desktopButtons.length, 8, `Expected 8 desktop top-level categories, got ${desktopButtons.length}`);
  for (const expected of ['FGA', 'AI 助手', 'Chaldea', '外观', '通用', '云端与协作', '下载与维护', '关于']) {
    assert.ok(desktopNavMatch[0].includes(expected), `Desktop rail must include "${expected}"`);
  }
  for (const removed of ['网络与快捷工具', 'Web 服务', '数据与隐私', '导航包与热更新']) {
    assert.equal(
      desktopNavMatch[0].includes(removed),
      false,
      `Desktop top-level rail must not include "${removed}"`,
    );
  }

  // Android mode: mobile Level 1 Hub renders 8 #settings-cat-* rows with zero top-level Web Server or Privacy
  setMockWindow({ __FGAA_ANDROID__: true });
  const androidHtml = renderToStaticMarkup(
    createElement(productSettingsMod.ProductSettingsPage, { active: true, onClose: () => {} }),
  );
  const androidCatIds = [...androidHtml.matchAll(/id="settings-cat-([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(androidCatIds, [
    'fgaa-fga',
    'fgaa-ai',
    'fgaa-chaldea',
    'appearance',
    'general',
    'fgaa-connect',
    'maintenance',
    'about',
  ]);
  assert.equal(androidCatIds.length, 8);
  assert.equal(androidCatIds.includes('connectivity'), false);
  assert.equal(androidCatIds.includes('fgaa-privacy'), false);
  assert.equal(androidHtml.includes('>Web 服务<'), false);

  // Legacy & deep-link routing maps every former top-level section cleanly to its new location
  assert.deepEqual(settingsPageMod.normalizeTargetSection('hotkeys'), { categoryId: 'general' });
  assert.deepEqual(settingsPageMod.normalizeTargetSection('webserver'), {
    categoryId: 'maintenance',
    maintenanceSubView: null,
  });
  assert.deepEqual(settingsPageMod.normalizeTargetSection('connectivity'), {
    categoryId: 'maintenance',
    maintenanceSubView: null,
  });
  assert.deepEqual(settingsPageMod.normalizeTargetSection('fgaa-privacy'), {
    categoryId: 'maintenance',
    maintenanceSubView: 'fgaa-privacy',
  });
  assert.deepEqual(settingsPageMod.normalizeTargetSection('fgaa-sync'), {
    categoryId: 'fgaa-connect',
    connectSubView: 'sync',
  });
  assert.deepEqual(settingsPageMod.normalizeTargetSection('fgaa-ugc'), {
    categoryId: 'fgaa-connect',
    connectSubView: 'ugc',
  });
  assert.deepEqual(settingsPageMod.normalizeTargetSection('fgaa-agent-console'), {
    categoryId: 'fgaa-connect',
    connectSubView: 'agent-console',
  });
});

test('S-P0-1 & S-P0-3: WebServerSection uses plain-language Wi-Fi risk prompt, maintenance defaults Debug & Advanced Network collapsed, and exposes quick log export on desktop', () => {
  setMockWindow({});

  // WebServerSection plain-language LAN risk copy (no raw 0.0.0.0) & full port/LAN controls preserved
  const webHtml = renderToStaticMarkup(createElement(webServerMod.WebServerSection, { embedded: true }));
  assert.match(webHtml, /允许同一 Wi-Fi 下其他设备用浏览器访问，切勿在公共 Wi-Fi 开启/);
  assert.equal(webHtml.includes('0.0.0.0'), false, 'WebServerSection must not expose raw 0.0.0.0');
  assert.match(webHtml, /type="number"[^>]*min="1"[^>]*max="65535"/);

  // SettingsPage maintenance & general source verification (Desktop Debug defaultOpen={false}, Advanced Network defaultOpen={false}, HotkeySection inside general)
  const settingsSource = readFileSync(resolve(mxuRoot, 'src/components/SettingsPage.tsx'), 'utf8');
  assert.doesNotMatch(settingsSource, /defaultOpen=\{!android\}/, 'Debug card must NOT default open on desktop');
  assert.match(settingsSource, /QuickExportLogsSection/);
  assert.match(settingsSource, /advancedNetworkTitle/);
  assert.match(settingsSource, /webServerRemoteGuide/);
  assert.match(settingsSource, /\{!android && <HotkeySection \/>\}/);
});

test('S-P0-2: Outdated contradictory copy is removed from AndroidCaptureSettings and AndroidInputSettings across all 5 locales', async () => {
  const forbiddenPhrases = [
    '捕获服务尚未接入自动化控制器',
    '启用它并不代表截图和自动化运行已就绪',
    '擷取服務尚未接入自動化控制器',
    '啟用它並不代表截圖和自動化執行已就緒',
    'Capture is not yet connected to the automation controller',
    'Enabling it does not mean capture and automation are ready',
  ];

  for (const locale of ALL_LOCALES) {
    await mxuI18n.setLanguage(locale);
    const capDesc = mxuI18n.default.t('androidCapture.description', { ns: 'fgaa' });
    const inputDesc = mxuI18n.default.t('androidInput.description', { ns: 'fgaa' });
    assert.ok(capDesc.trim().length > 0, `${locale}: androidCapture.description should be non-empty`);
    assert.ok(inputDesc.trim().length > 0, `${locale}: androidInput.description should be non-empty`);
    for (const phrase of forbiddenPhrases) {
      assert.equal(capDesc.includes(phrase), false, `${locale} capture desc must not contain "${phrase}"`);
      assert.equal(inputDesc.includes(phrase), false, `${locale} input desc must not contain "${phrase}"`);
    }
  }
  await mxuI18n.setLanguage('zh-CN');
});

test('S-P0-2: AndroidRuntimeStatusPanel (runtime) converges first screen to summary + screensaver + memory reclaim, collapses diagnostics, conditionally shows release-touches, and localizes all healthState & recoveryAction enums across 5 locales', async () => {
  setMockWindow({ __FGAA_ANDROID__: true });

  // 1. All 8 health states and 5 recovery actions map cleanly across all 5 locales without raw enums
  for (const locale of ALL_LOCALES) {
    await mxuI18n.setLanguage(locale);
    const t = (key: string, opts?: Record<string, unknown>) =>
      mxuI18n.default.t(key, { ns: 'fgaa', ...opts });

    for (const state of [...captureHealthStates, 'UNKNOWN'] as const) {
      const label = runtimePanelMod.formatCaptureHealthLabel(state, t);
      assert.ok(label.trim().length > 0, `${locale} healthState ${state} empty`);
      assert.equal(label.includes(state), false, `${locale} healthState leaked raw enum ${state}: ${label}`);
    }
    for (const action of ALL_RECOVERY_ACTIONS) {
      const label = runtimePanelMod.formatRecoveryActionLabel(action, t);
      assert.ok(label.trim().length > 0, `${locale} recoveryAction ${action} empty`);
      assert.equal(label.includes(action), false, `${locale} recoveryAction leaked raw enum ${action}: ${label}`);
    }
  }
  await mxuI18n.setLanguage('zh-CN');

  const staleCapture = {
    available: true,
    active: false,
    requesting: false,
    draining: false,
    displayId: 2,
    width: 1280,
    height: 720,
    orientation: 1,
    awaitingFreshFrame: false,
    focusBadge: {
      mode: 'COMPATIBLE' as const,
      requestedMode: 'REQUESTED' as const,
      reason: '',
      retriedWithCompatibleFlags: true,
      severity: 'warning' as const,
      canAssumeIndependentFocus: false,
      showCompatibleFirstTapHint: true,
    },
    healthState: 'PERMISSION_DISCONNECTED' as const,
    recoveryAction: 'REGRANT_PERMISSION',
    gameTaskState: '',
    lastFrameAtMs: null,
    lastFrameWallMs: null,
    frameAgeMs: 4200,
    isStaleOrDisconnected: true,
    error: '',
  };

  // 2. Healthy input (no touch fault): release touches button is HIDDEN; diagnostics card is COLLAPSED; zero raw enum strings
  const collapsedHtml = renderToStaticMarkup(
    createElement(runtimePanelMod.AndroidRuntimeStatusPanel, {
      mode: 'runtime',
      initialCaptureForTest: staleCapture,
      initialInputFaultForTest: { enabled: true, heldContacts: 0, fault: '' },
      diagnosticsExtra: createElement('div', { 'data-testid': 'manual-low-level-controls' }, 'LOW_LEVEL'),
    }),
  );
  assert.match(collapsedHtml, /data-testid="android-runtime-connection-summary"/);
  assert.match(collapsedHtml, /data-testid="open-connection-wizard-btn"/);
  assert.match(collapsedHtml, /应用内黑屏省电（屏保）/);
  assert.match(collapsedHtml, /name="webview_reclaim_enabled"/);
  assert.equal(
    collapsedHtml.includes('runtime-summary-release-touches-btn'),
    false,
    'Release touches button must stay hidden when there is no touch fault',
  );
  assert.match(
    collapsedHtml,
    /data-testid="android-runtime-diagnostics-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.equal(
    collapsedHtml.includes('manual-low-level-controls'),
    false,
    'Manual low-level Shizuku/input/capture panels must stay collapsed by default',
  );
  assert.match(collapsedHtml, /授权已断开/);
  assert.match(collapsedHtml, /重新授予截屏或 Shizuku 权限/);
  assert.equal(collapsedHtml.includes('PERMISSION_DISCONNECTED'), false);
  assert.equal(collapsedHtml.includes('REGRANT_PERMISSION'), false);

  // 3. Touch fault active + diagnostics expanded: release touches button appears AND low-level controls & focus diagnostics render
  const faultExpandedHtml = renderToStaticMarkup(
    createElement(runtimePanelMod.AndroidRuntimeStatusPanel, {
      mode: 'runtime',
      defaultDiagnosticsOpen: true,
      initialCaptureForTest: staleCapture,
      initialInputFaultForTest: { enabled: true, heldContacts: 2, fault: 'stuck' },
      diagnosticsExtra: createElement('div', { 'data-testid': 'manual-low-level-controls' }, 'LOW_LEVEL'),
    }),
  );
  assert.match(faultExpandedHtml, /data-testid="runtime-summary-release-touches-btn"/);
  assert.match(faultExpandedHtml, /释放所有触点/);
  assert.match(faultExpandedHtml, /data-testid="manual-low-level-controls"/);
  assert.match(faultExpandedHtml, /独立屏幕焦点模式/);
  assert.match(faultExpandedHtml, /4\.2s/);
  assert.equal(faultExpandedHtml.includes('PERMISSION_DISCONNECTED'), false);
  assert.equal(faultExpandedHtml.includes('REGRANT_PERMISSION'), false);
});

test('S-P0-3: AutomationComponentPanel collapses metrics/accelerator when ready and auto-expands when missing or errored', () => {
  setMockWindow({});

  const baseStatus = {
    state: 'ready' as const,
    platform: 'windows',
    arch: 'x86_64',
    maaVersion: 'v6.1.0-rc.1',
    downloadTotalBytes: 90 * 1024 * 1024,
    installedDiskBytes: 110 * 1024 * 1024,
    activeRouteLabel: 'direct',
    hasResumableCache: false,
    canRollback: true,
    requiresRestart: false,
    failures: [],
    accelerator: { ...autoCompStoreMod.DEFAULT_ACCELERATOR_CONFIG },
  };

  // Ready state -> compact summary row + collapsed advanced details card
  const readyHtml = renderToStaticMarkup(
    createElement(autoCompMod.AutomationComponentPanel, {
      statusOverrideForTest: baseStatus as never,
    }),
  );
  assert.match(readyHtml, /已就绪/);
  assert.match(
    readyHtml,
    /data-testid="automation-component-advanced-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.equal(readyHtml.includes('windows/x86_64'), false);
  assert.equal(readyHtml.includes('<dl'), false);
  assert.equal(readyHtml.includes('测试连接（Release 与 Raw）'), false);

  // Missing state (not ready) -> auto-expands advanced card
  const missingHtml = renderToStaticMarkup(
    createElement(autoCompMod.AutomationComponentPanel, {
      statusOverrideForTest: { ...baseStatus, state: 'missing' } as never,
    }),
  );
  assert.match(
    missingHtml,
    /data-testid="automation-component-advanced-card"[^>]*>[\s\S]*?aria-expanded="true"/,
  );
  assert.match(missingHtml, /windows\/x86_64/);

  // Error / download failure state -> auto-expands advanced card with metrics, verify/rollback & GitHub accelerator probe
  const errorHtml = renderToStaticMarkup(
    createElement(autoCompMod.AutomationComponentPanel, {
      statusOverrideForTest: {
        ...baseStatus,
        state: 'error',
        failures: [
          {
            fileId: 'maa-zip',
            label: 'MaaFramework',
            reason: 'timeout',
            upstreamUrl: 'https://github.com/MaaXYZ/MaaFramework/releases',
          },
        ],
      } as never,
    }),
  );
  assert.match(
    errorHtml,
    /data-testid="automation-component-advanced-card"[^>]*>[\s\S]*?aria-expanded="true"/,
  );
  assert.match(errorHtml, /windows\/x86_64/);
  assert.match(errorHtml, /完整性校验与自检/);
  assert.match(errorHtml, /测试连接（Release 与 Raw）/);
});

test('S-P0-3: AndroidRuntimeStatusPanel (maintenance) folds ABI and signing fingerprint into Version Details and provides .zip file picker', () => {
  setMockWindow({ __FGAA_ANDROID__: true });

  const sampleVersions = {
    available: true,
    apkVersion: '1.2.3 (123)',
    abi: 'arm64-v8a',
    signingFingerprint: 'AA:BB:CC:DD:EE:FF',
    maaRuntimeVersion: 'v6.1.0',
    automationResourceVersion: '2026.12.28',
    chaldeaDataVersion: '2026.12.27',
  };

  // Default collapsed: shows APK version, runtime state & resource version, hides ABI & signingFingerprint
  const collapsedHtml = renderToStaticMarkup(
    createElement(runtimePanelMod.AndroidRuntimeStatusPanel, {
      mode: 'maintenance',
      initialVersionsForTest: sampleVersions,
    }),
  );
  assert.match(collapsedHtml, /1\.2\.3 \(123\)/);
  assert.match(collapsedHtml, /空闲就绪/);
  assert.match(collapsedHtml, /2026\.12\.28/);
  assert.match(
    collapsedHtml,
    /data-testid="android-version-details-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.equal(collapsedHtml.includes('arm64-v8a'), false);
  assert.equal(collapsedHtml.includes('AA:BB:CC:DD:EE:FF'), false);

  // Expanded details & repair: preserves ABI, signing fingerprint, MAA runtime, Chaldea data & .zip file picker
  const expandedHtml = renderToStaticMarkup(
    createElement(runtimePanelMod.AndroidRuntimeStatusPanel, {
      mode: 'maintenance',
      defaultVersionDetailsOpen: true,
      defaultRepairOpen: true,
      initialVersionsForTest: sampleVersions,
    }),
  );
  assert.match(expandedHtml, /arm64-v8a/);
  assert.match(expandedHtml, /AA:BB:CC:DD:EE:FF/);
  assert.match(expandedHtml, /v6\.1\.0/);
  assert.match(expandedHtml, /2026\.12\.27/);
  assert.match(expandedHtml, /data-testid="android-repair-browse-btn"/);
  assert.match(expandedHtml, /data-testid="android-repair-path-input"/);
});

test('UI compliance guardrail: all Wave 2 settings files use MXU semantic tokens with zero hardcoded neutral colors or bg-accent text-white', () => {
  const files = [
    'src/fgaa/ProductSettingsPage.tsx',
    'src/fgaa/GlobalSettingsPage.tsx',
    'src/fgaa/AndroidCaptureSettings.tsx',
    'src/fgaa/AndroidInputSettings.tsx',
    'src/fgaa/AndroidPrivilegeSettings.tsx',
    'src/fgaa/AndroidRuntimeStatusPanel.tsx',
    'src/fgaa/AutomationComponentPanel.tsx',
    'src/components/SettingsPage.tsx',
    'src/components/settings/WebServerSection.tsx',
    'src/components/settings/DebugSection.tsx',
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
  for (const rel of files) {
    const src = readFileSync(resolve(mxuRoot, rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(src), false, `${rel} must not contain ${pattern}`);
    }
  }
});
