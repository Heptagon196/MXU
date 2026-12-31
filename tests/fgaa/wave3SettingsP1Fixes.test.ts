import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import {
  FINE_TUNE_PRESETS,
  VISIBLE_FINE_TUNE_COUNT,
  applyFineTunePreset,
  detectFineTunePreset,
  visibleFineTuneKeys,
} from '../../src/fgaa/fineTune.ts';
import {
  coreBattleGlobalKeys,
  getVisibleInventoryGlobalKeys,
  getVisibleMoreBattleGlobalKeys,
  globalDefaults,
  globalGroups,
  hiddenGlobalKeys,
  moreBattleGlobalKeys,
  validateGlobals,
} from '../../src/fgaa/globalSettings.ts';

const mxuRoot = fileURLToPath(new URL('../..', import.meta.url));
const ALL_LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const;

let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let globalSettingsPageMod: typeof import('../../src/fgaa/GlobalSettingsPage.tsx');
let fineTuneFieldMod: typeof import('../../src/fgaa/FineTuneField.tsx');
let generalSectionMod: typeof import('../../src/components/settings/GeneralSection.tsx');
let appStoreMod: typeof import('../../src/stores/appStore.ts');
let webDavPageMod: typeof import('../../src/fgaa/sync/WebDavSyncSettingsPage.tsx');
let ugcSectionMod: typeof import('../../src/fgaa/ugc/UgcSettingsSection.tsx');
let ugcBridgeMod: typeof import('../../src/fgaa/ugc/ugcBridge.ts');
let storageSettingsMod: typeof import('../../src/fgaa/StorageSettings.tsx');
let recordingBrowserMod: typeof import('../../src/fgaa/RecordingBrowser.tsx');
let pendingCapturesMod: typeof import('../../src/fgaa/PendingSupportCaptures.tsx');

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
    cacheDir: join(tmpdir(), `mxu-wave3-settings-p1-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    appType: 'custom',
  });

  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  await Promise.all(ALL_LOCALES.map((loc) => mxuI18n.ensureLocaleResourcesLoaded(loc)));
  await mxuI18n.setLanguage('zh-CN');

  globalSettingsPageMod = await server.ssrLoadModule('/src/fgaa/GlobalSettingsPage.tsx');
  fineTuneFieldMod = await server.ssrLoadModule('/src/fgaa/FineTuneField.tsx');
  generalSectionMod = await server.ssrLoadModule('/src/components/settings/GeneralSection.tsx');
  appStoreMod = await server.ssrLoadModule('/src/stores/appStore.ts');
  webDavPageMod = await server.ssrLoadModule('/src/fgaa/sync/WebDavSyncSettingsPage.tsx');
  ugcSectionMod = await server.ssrLoadModule('/src/fgaa/ugc/UgcSettingsSection.tsx');
  ugcBridgeMod = await server.ssrLoadModule('/src/fgaa/ugc/ugcBridge.ts');
  storageSettingsMod = await server.ssrLoadModule('/src/fgaa/StorageSettings.tsx');
  recordingBrowserMod = await server.ssrLoadModule('/src/fgaa/RecordingBrowser.tsx');
  pendingCapturesMod = await server.ssrLoadModule('/src/fgaa/PendingSupportCaptures.tsx');
});

after(async () => {
  setMockWindow(undefined);
  await server?.close();
});

test('S-P1-1: Fine-tune helpers dynamically compute 11 visible keys, validate 3 rhythm presets, and preserve battle/inventory key invariants', () => {
  assert.equal(VISIBLE_FINE_TUNE_COUNT, 11);
  assert.equal(visibleFineTuneKeys.length, 11);
  for (const hidden of hiddenGlobalKeys) {
    assert.equal(visibleFineTuneKeys.includes(hidden), false);
  }

  assert.deepEqual(
    [...coreBattleGlobalKeys, ...moreBattleGlobalKeys].sort(),
    [...globalGroups.battle].sort(),
  );

  // Presets round-trip cleanly and always produce valid GlobalSettings
  assert.equal(detectFineTunePreset(globalDefaults), 'standard');
  const stableSettings = applyFineTunePreset(globalDefaults, 'stable');
  assert.equal(detectFineTunePreset(stableSettings), 'stable');
  assert.deepEqual(validateGlobals(stableSettings), stableSettings);

  const fastSettings = applyFineTunePreset(globalDefaults, 'fast');
  assert.equal(detectFineTunePreset(fastSettings), 'fast');
  assert.deepEqual(validateGlobals(fastSettings), fastSettings);

  assert.equal(
    detectFineTunePreset({ ...globalDefaults, wait_multiplier: 115 }),
    'custom',
  );
  assert.ok(FINE_TUNE_PRESETS.stable.wait_multiplier > FINE_TUNE_PRESETS.standard.wait_multiplier);
  assert.ok(FINE_TUNE_PRESETS.fast.wait_multiplier < FINE_TUNE_PRESETS.standard.wait_multiplier);

  // Conditional disclosure helpers
  assert.equal(
    getVisibleMoreBattleGlobalKeys({ screenshot_drops: false }).includes('screenshot_drops_unmodified'),
    false,
  );
  assert.equal(
    getVisibleMoreBattleGlobalKeys({ screenshot_drops: true }).includes('screenshot_drops_unmodified'),
    true,
  );

  assert.deepEqual(
    getVisibleInventoryGlobalKeys({
      inventory_full_servant_action: 'stop',
      inventory_full_ce_action: 'stop',
    }),
    ['inventory_full_servant_action', 'inventory_full_ce_action'],
  );
  assert.deepEqual(
    getVisibleInventoryGlobalKeys({
      inventory_full_servant_action: 'archive',
      inventory_full_ce_action: 'stop',
    }),
    [
      'inventory_full_servant_action',
      'inventory_full_ember_max_rarity',
      'inventory_full_ce_action',
      'inventory_full_max_clear_count',
    ],
  );
  assert.deepEqual(
    getVisibleInventoryGlobalKeys({
      inventory_full_servant_action: 'stop',
      inventory_full_ce_action: 'burn',
    }),
    [
      'inventory_full_servant_action',
      'inventory_full_ce_action',
      'inventory_full_archive_bond_ce',
      'inventory_full_max_clear_count',
    ],
  );
});

test('S-P1-1: GlobalSettingsPage converges server scope bar, conditionally discloses inventory & drop screenshots, folds secondary battle prefs, removes -1 magic copy, and reports 11 fine-tune items', () => {
  setMockWindow({});

  // 1. Default root screen: compact per-server button (no 6-server tablist), collapsed More Battle Prefs, conditional inventory hidden, count = 11 (never 29)
  const defaultRootHtml = renderToStaticMarkup(
    createElement(globalSettingsPageMod.GlobalSettingsPage, {
      valuesOverrideForTest: { ...globalDefaults },
      serverOverridesForTest: {},
    }),
  );
  assert.match(defaultRootHtml, /data-testid="global-settings-expand-server-scope"/);
  assert.match(defaultRootHtml, /按区服单独配置/);
  assert.equal(defaultRootHtml.includes('data-testid="global-settings-server-tabs"'), false);
  assert.match(
    defaultRootHtml,
    /data-testid="more-battle-preferences-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.equal(defaultRootHtml.includes('name="screenshot_drops"'), false);
  assert.equal(defaultRootHtml.includes('name="selected_boost_item"'), false);
  assert.equal(defaultRootHtml.includes('name="skip_servant_face_card_check"'), false);
  assert.equal(defaultRootHtml.includes('name="treat_support_like_own_servant"'), false);
  assert.equal(defaultRootHtml.includes('name="inventory_full_ember_max_rarity"'), false);
  assert.equal(defaultRootHtml.includes('name="inventory_full_archive_bond_ce"'), false);
  assert.equal(defaultRootHtml.includes('name="inventory_full_max_clear_count"'), false);
  assert.match(defaultRootHtml, /11 项运行微调参数/);
  assert.equal(defaultRootHtml.includes('29 项'), false);

  // 2. Existing server override auto-expands 6-server tabs; expanding More Battle Prefs with screenshot_drops=false hides unmodified option, removes -1 magic text, adds plain hints
  const expandedNoDropHtml = renderToStaticMarkup(
    createElement(globalSettingsPageMod.GlobalSettingsPage, {
      valuesOverrideForTest: {
        ...globalDefaults,
        screenshot_drops: false,
        inventory_full_servant_action: 'archive',
        inventory_full_ce_action: 'archive_then_burn',
      },
      serverOverridesForTest: { Jp: { story_skip: true } },
      defaultMoreBattleOpenForTest: true,
    }),
  );
  assert.match(expandedNoDropHtml, /data-testid="global-settings-server-tabs"/);
  assert.match(expandedNoDropHtml, /name="screenshot_drops"/);
  assert.equal(expandedNoDropHtml.includes('name="screenshot_drops_unmodified"'), false);
  assert.match(expandedNoDropHtml, /name="selected_boost_item"/);
  assert.equal(expandedNoDropHtml.includes('-1 为不使用'), false);
  assert.match(expandedNoDropHtml, /普通周回保持「不使用」即可/);
  assert.match(expandedNoDropHtml, /仅在配队未使用「按从者选卡」时建议开启/);
  assert.match(expandedNoDropHtml, /name="inventory_full_ember_max_rarity"/);
  assert.match(expandedNoDropHtml, /name="inventory_full_archive_bond_ce"/);
  assert.match(expandedNoDropHtml, /name="inventory_full_max_clear_count"/);

  // 3. Enabling screenshot_drops reveals screenshot_drops_unmodified
  const expandedWithDropHtml = renderToStaticMarkup(
    createElement(globalSettingsPageMod.GlobalSettingsPage, {
      valuesOverrideForTest: { ...globalDefaults, screenshot_drops: true },
      defaultMoreBattleOpenForTest: true,
    }),
  );
  assert.match(expandedWithDropHtml, /name="screenshot_drops_unmodified"/);

  // 4. Advanced subview reports 11 items (never 29)
  const advancedHtml = renderToStaticMarkup(
    createElement(globalSettingsPageMod.GlobalSettingsPage, {
      initialSubViewForTest: 'advanced',
      valuesOverrideForTest: { ...globalDefaults },
    }),
  );
  assert.match(advancedHtml, /11 项运行节奏与微调参数/);
  assert.equal(advancedHtml.includes('29 项'), false);

  // 5. Fine-tune subview: 3 presets on top + collapsed 11 custom sliders + inline description & reset button (no info modal)
  const fineTuneCollapsedHtml = renderToStaticMarkup(
    createElement(globalSettingsPageMod.GlobalSettingsPage, {
      initialSubViewForTest: 'fineTune',
      valuesOverrideForTest: { ...globalDefaults },
    }),
  );
  assert.match(fineTuneCollapsedHtml, /运行节奏预设/);
  assert.match(fineTuneCollapsedHtml, /data-testid="fine-tune-preset-stable"/);
  assert.match(fineTuneCollapsedHtml, /aria-pressed="true"[^>]*data-testid="fine-tune-preset-standard"/);
  assert.match(fineTuneCollapsedHtml, /data-testid="fine-tune-preset-fast"/);
  assert.match(
    fineTuneCollapsedHtml,
    /data-testid="fine-tune-custom-params-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.equal(fineTuneCollapsedHtml.includes('data-testid="fine-tune-field-'), false);

  const fineTuneExpandedHtml = renderToStaticMarkup(
    createElement(globalSettingsPageMod.GlobalSettingsPage, {
      initialSubViewForTest: 'fineTune',
      valuesOverrideForTest: { ...globalDefaults },
      defaultFineTuneCustomOpenForTest: true,
    }),
  );
  assert.match(fineTuneExpandedHtml, /data-testid="fine-tune-field-support_swipes_per_update_x"/);
  assert.match(fineTuneExpandedHtml, /每次刷新助战列表之前，滚动列表的次数。/);
  assert.match(fineTuneExpandedHtml, /data-testid="fine-tune-reset-support_swipes_per_update_x"/);
  assert.equal(fineTuneExpandedHtml.includes('说明与重置'), false);

  // Direct FineTuneField with non-default value enables inline reset button
  const editedFieldHtml = renderToStaticMarkup(
    createElement(fineTuneFieldMod.FineTuneField, {
      name: 'wait_multiplier',
      initialValue: 130,
      resetVersion: 0,
      onEdited: () => {},
    }),
  );
  assert.match(editedFieldHtml, /按比例调整所有等待与延迟/);
  assert.match(editedFieldHtml, /data-testid="fine-tune-reset-wait_multiplier"/);
  assert.doesNotMatch(editedFieldHtml, /<button[^>]*data-testid="fine-tune-reset-wait_multiplier"[^>]*\bdisabled=""/);
});

test('S-P1-2: GeneralSection hides telemetry without Sentry DSN, conditionally shows autoRunOnLaunch, uses SettingsPrimitives, and collapses preview/FPS/window/singleInstance', () => {
  setMockWindow({});

  // Default state: no Sentry DSN, no autoStartInstanceId, advanced card collapsed
  appStoreMod.useAppStore.setState({
    projectInterface: { interface_version: 2, name: 'FGAA', version: '0.1.0', controller: [], resource: [], task: [] } as never,
    instances: [{ id: 'inst-1', name: '国服主号' }] as never,
    autoStartInstanceId: undefined,
    autoRunOnLaunch: false,
    backendOS: 'windows',
  });

  const defaultHtml = renderToStaticMarkup(
    createElement(generalSectionMod.GeneralSection, {
      projectInterfaceOverrideForTest: {
        interface_version: 2,
        name: 'FGAA',
        version: '0.1.0',
        controller: [],
        resource: [],
        task: [],
      } as never,
      autoStartInstanceIdOverrideForTest: '',
    }),
  );
  assert.equal(defaultHtml.includes('帮助改进软件'), false, 'Telemetry must be hidden when no Sentry DSN is configured');
  assert.equal(defaultHtml.includes('手动启动时也自动执行'), false, 'autoRunOnLaunch must stay hidden when no auto-start instance is selected');
  assert.match(defaultHtml, /自动清理运行日志/);
  assert.match(defaultHtml, /删除操作需要二次确认/);
  assert.match(
    defaultHtml,
    /data-testid="general-advanced-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.equal(defaultHtml.includes('aria-label="显示选项预览"'), false);
  assert.equal(defaultHtml.includes('aria-label="多开检测"'), false);
  assert.equal(defaultHtml.includes('在任务列表中显示选项的快捷预览信息'), false);
  assert.equal(defaultHtml.includes('将窗口大小恢复为默认值'), false);
  assert.equal(defaultHtml.includes('aria-controls='), false);

  // With Sentry DSN + selected autoStartInstanceId + expanded advanced card
  const expandedHtml = renderToStaticMarkup(
    createElement(generalSectionMod.GeneralSection, {
      defaultAdvancedOpen: true,
      projectInterfaceOverrideForTest: {
        interface_version: 2,
        name: 'FGAA',
        version: '1.0.0',
        controller: [],
        resource: [],
        task: [],
        telemetry: { sentry: { dsn: 'https://examplePublicKey@o0.ingest.sentry.io/0' } },
      } as never,
      autoStartInstanceIdOverrideForTest: 'inst-1',
    }),
  );
  assert.match(expandedHtml, /帮助改进软件/);
  assert.match(expandedHtml, /手动启动时也自动执行/);
  assert.match(expandedHtml, /aria-label="显示选项预览"/);
  assert.match(expandedHtml, /实时截图帧率/);
});

test('S-P1-3: WebDavSyncSettingsPage slims disabled/disconnected state, adds 2 scope presets + collapsible 11-item details, folds multi-region/recovery/danger, and removes HTTP/spaceId jargon across 5 locales', async () => {
  setMockWindow({});

  // Scope preset detection
  assert.equal(
    webDavPageMod.detectWebDavScopePreset(webDavPageMod.WEBDAV_SCOPE_PRESETS.core_only),
    'core_only',
  );
  assert.equal(
    webDavPageMod.detectWebDavScopePreset(webDavPageMod.WEBDAV_SCOPE_PRESETS.full_personal),
    'full_personal',
  );
  assert.equal(
    webDavPageMod.detectWebDavScopePreset({
      ...webDavPageMod.WEBDAV_SCOPE_PRESETS.core_only,
      screenshots: true,
    }),
    'custom',
  );

  // 1. Disabled & disconnected: ONLY master switch + server connection card
  const disabledHtml = renderToStaticMarkup(
    createElement(webDavPageMod.WebDavSyncSettingsPage, {
      embedded: true,
      snapshotOverrideForTest: {
        config: {
          enabled: false,
          spaceId: null,
          baseUrl: '',
        } as never,
        connectionTest: null,
      },
    }),
  );
  assert.match(disabledHtml, /启用 WebDAV 同步/);
  assert.match(disabledHtml, /data-testid="sync-connection-section"/);
  assert.match(disabledHtml, /客户端加密口令/);
  assert.equal(disabledHtml.includes('data-testid="sync-live-status-bar"'), false);
  assert.equal(disabledHtml.includes('data-testid="sync-space-section"'), false);
  assert.equal(disabledHtml.includes('data-testid="sync-scopes-section"'), false);
  assert.equal(disabledHtml.includes('data-testid="sync-recovery-card"'), false);
  assert.equal(disabledHtml.includes('data-testid="sync-danger-card"'), false);

  // 2. Enabled & connected: shows live status, space section, 2 presets; multi-region, 11-item details, recovery, danger are all collapsed by default
  const connectedHtml = renderToStaticMarkup(
    createElement(webDavPageMod.WebDavSyncSettingsPage, {
      embedded: true,
      snapshotOverrideForTest: {
        state: 'idle',
        config: {
          enabled: true,
          spaceId: 'sp_demo_001',
          baseUrl: 'https://dav.example.com/dav/',
          supportsConditionalWrite: false,
        } as never,
        connectionTest: {
          ok: true,
          supportsConditionalWrite: false,
          canRead: true,
          canWrite: true,
          canCleanup: true,
          degradedReason: null,
          spaces: [],
          error: null,
        },
      },
    }),
  );
  assert.match(connectedHtml, /data-testid="sync-live-status-bar"/);
  assert.match(connectedHtml, /data-testid="sync-space-section"/);
  assert.match(connectedHtml, /aria-pressed="true"[^>]*data-testid="sync-scope-preset-core_only"/);
  assert.match(connectedHtml, /data-testid="sync-scope-preset-full_personal"/);
  assert.match(connectedHtml, /仅同步配队与设置/);
  assert.match(connectedHtml, /全量含个人档案与 AI/);
  assert.match(connectedHtml, /当前网盘不支持多端防覆盖校验，已自动切换为单向备份模式/);
  assert.match(connectedHtml, /输入同步空间编号/);
  assert.equal(connectedHtml.includes('强 ETag'), false);
  assert.equal(connectedHtml.includes('If-Match'), false);
  assert.equal(connectedHtml.includes('spaceId'), false);

  for (const testId of [
    'sync-linked-scopes-card',
    'sync-scopes-custom-card',
    'sync-recovery-card',
    'sync-danger-card',
  ]) {
    assert.match(
      connectedHtml,
      new RegExp(`data-testid="${testId}"[^>]*>[\\s\\S]*?aria-expanded="false"`),
      `${testId} must be collapsed by default`,
    );
  }
  assert.equal(connectedHtml.includes('data-testid="fgaa-sync-linked-scopes"'), false);

  // 3. Expanded collapsible cards preserve all 11 switches, multi-region editor, recovery points & unbind/clear remote
  const expandedHtml = renderToStaticMarkup(
    createElement(webDavPageMod.WebDavSyncSettingsPage, {
      embedded: true,
      defaultLinkedScopesOpenForTest: true,
      defaultScopesCustomOpenForTest: true,
      defaultRecoveryOpenForTest: true,
      defaultDangerOpenForTest: true,
      snapshotOverrideForTest: {
        state: 'idle',
        config: {
          enabled: true,
          spaceId: 'sp_demo_001',
          baseUrl: 'https://dav.example.com/dav/',
          supportsConditionalWrite: true,
        } as never,
      },
    }),
  );
  assert.match(expandedHtml, /data-testid="fgaa-sync-linked-scopes"/);
  assert.match(expandedHtml, /仅 Wi-Fi 传输附件/);
  assert.match(expandedHtml, /刷新恢复点/);
  assert.match(expandedHtml, /解绑同步/);
  assert.match(expandedHtml, /清除云端数据/);
  assert.equal(expandedHtml.includes('FGAA/v1/'), false);

  // 4. All 5 locales remove strong ETag / If-Match / spaceId jargon
  const forbiddenSyncJargon = ['强 ETag', '強 ETag', '強 ETag', 'If-Match', 'strong ETag', 'Strong ETag', 'spaceId', 'FGAA/v1/'];
  for (const locale of ALL_LOCALES) {
    await mxuI18n.setLanguage(locale);
    const checkedKeys = [
      'sync.connection.capConditional',
      'sync.connection.degradedWarning',
      'sync.space.manualSpacePlaceholder',
      'sync.danger.clearRemoteDesc',
      'sync.danger.confirmClearPrompt',
    ];
    for (const key of checkedKeys) {
      const value = mxuI18n.default.t(key, { ns: 'fgaa', spaceId: 'demo123' });
      assert.ok(value && value !== key, `${locale}: ${key} must be translated`);
      for (const jargon of forbiddenSyncJargon) {
        assert.equal(
          value.includes(jargon),
          false,
          `${locale} ${key} must not contain "${jargon}", got: ${value}`,
        );
      }
    }
  }
  await mxuI18n.setLanguage('zh-CN');
});

test('S-P1-4: UgcSettingsSection prioritizes localization + defaults, collapses PAT/proxy/sources/schedule, unifies 4 connectivity tests into 1, hides readonly inputs, and rewrites MXU/Whisper copy', async () => {
  setMockWindow({});
  const defaultSettings = ugcBridgeMod.createDefaultUgcSettings();
  const customSource = {
    id: 'custom_demo',
    displayName: '玩家社区源',
    url: 'https://github.com/player/fgaa-community',
    owner: 'player',
    repo: 'fgaa-community',
    partyCategory: '配队',
    skillCategory: 'AI 技能',
    localizationCategory: '图鉴汉化',
    navigationCategory: '导航适配',
    enabled: true,
    readonly: false,
  };

  // 1. Default screen: localization switch & text/voice priority on top (no Whisper), all 4 advanced cards collapsed
  const collapsedHtml = renderToStaticMarkup(
    createElement(ugcSectionMod.UgcSettingsSection, {
      embedded: true,
      initialSettingsForTest: defaultSettings,
    }),
  );
  assert.match(collapsedHtml, /data-testid="ugc-primary-localization-section"/);
  assert.match(collapsedHtml, /启用图鉴汉化仓库自动更新/);
  assert.match(collapsedHtml, /本机语音转写与社区语音转写并存时的默认偏好/);
  assert.match(collapsedHtml, /本机语音转写优先/);
  assert.equal(collapsedHtml.includes('Whisper'), false);

  for (const testId of [
    'ugc-loc-schedule-card',
    'ugc-pat-card',
    'ugc-sources-card',
    'ugc-proxy-card',
  ]) {
    assert.match(
      collapsedHtml,
      new RegExp(`data-testid="${testId}"[^>]*>[\\s\\S]*?aria-expanded="false"`),
      `${testId} must be collapsed by default`,
    );
  }
  assert.equal(collapsedHtml.includes('github_pat_'), false);
  assert.equal(collapsedHtml.includes('ugc-test-connectivity-official'), false);

  // Primary section must precede PAT/sources/proxy in DOM order
  assert.ok(
    collapsedHtml.indexOf('ugc-primary-localization-section') <
      collapsedHtml.indexOf('ugc-pat-card'),
  );

  // 2. Expanded sources + proxy: single unified connectivity button, no disabled inputs on readonly source, editable inputs on custom source, on-demand add form, proxy copy says 应用网络代理
  const expandedHtml = renderToStaticMarkup(
    createElement(ugcSectionMod.UgcSettingsSection, {
      embedded: true,
      initialSettingsForTest: {
        ...defaultSettings,
        sources: [...defaultSettings.sources, customSource],
      },
      defaultSourcesOpenForTest: true,
      defaultProxyOpenForTest: true,
      defaultConnectivityExpandedForTest: true,
      initialTestResultsForTest: {
        'official:party': { ok: true, message: 'OK', mode: 'public' },
        'official:skill': { ok: true, message: 'OK', mode: 'public' },
        'official:localization': { ok: true, message: 'OK', mode: 'public' },
      },
    }),
  );
  assert.match(expandedHtml, /data-testid="ugc-test-connectivity-official"/);
  assert.match(expandedHtml, /检测连通性/);
  assert.equal(expandedHtml.includes('测试配队源'), false);
  assert.equal(expandedHtml.includes('测试技能源'), false);
  assert.equal(expandedHtml.includes('测试汉化源'), false);
  assert.equal(expandedHtml.includes('测试导航源'), false);
  // Readonly official source has NO category input boxes; custom source DOES
  assert.equal(expandedHtml.includes('data-testid="ugc-source-loc-category-official"'), false);
  assert.match(expandedHtml, /data-testid="ugc-source-loc-category-custom_demo"/);
  // Add source form hidden behind toggle button by default
  assert.match(expandedHtml, /data-testid="ugc-toggle-add-source-btn"/);
  assert.equal(expandedHtml.includes('data-testid="ugc-add-source-form"'), false);
  // Unified connectivity summary + 3-category breakdown
  assert.match(expandedHtml, /data-testid="ugc-connectivity-summary-official"/);
  assert.match(expandedHtml, /3\/3/);
  assert.match(expandedHtml, /data-testid="ugc-connectivity-details-official"/);
  // Proxy placeholder rewritten without internal MXU name
  assert.match(expandedHtml, /应用网络代理/);
  assert.equal(expandedHtml.includes('MXU 全局下载代理'), false);

  // 3. Expanded add-source form renders all 6 inputs
  const addFormHtml = renderToStaticMarkup(
    createElement(ugcSectionMod.UgcSettingsSection, {
      embedded: true,
      initialSettingsForTest: defaultSettings,
      defaultSourcesOpenForTest: true,
      defaultAddSourceOpenForTest: true,
    }),
  );
  assert.match(addFormHtml, /data-testid="ugc-add-source-form"/);

  // 4. Verify rewritten ugcSettingsUi keys across all 5 locales contain no Whisper or MXU
  for (const locale of ALL_LOCALES) {
    await mxuI18n.setLanguage(locale);
    const voiceTitle = mxuI18n.default.t('ugcSettingsUi.defaultVoiceJpPriority', { ns: 'fgaa' });
    const voiceOpt = mxuI18n.default.t('ugcSettingsUi.voicePriorityLocalAsrFirst', { ns: 'fgaa' });
    const proxyPh = mxuI18n.default.t('ugcSettingsUi.proxyOverridePlaceholder', { ns: 'fgaa' });
    assert.equal(voiceTitle.includes('Whisper'), false, `${locale} voiceTitle leaked Whisper`);
    assert.equal(voiceOpt.includes('Whisper'), false, `${locale} voiceOpt leaked Whisper`);
    assert.equal(proxyPh.includes('MXU'), false, `${locale} proxyPlaceholder leaked MXU`);
  }
  await mxuI18n.setLanguage('zh-CN');
});

test('S-P1-5: StorageSettings folds legacy support image library, RecordingBrowser removes duplicate title, and PendingSupportCaptures auto-hides when empty and pins at top when populated', () => {
  setMockWindow({});

  // 1. PendingSupportCaptures auto-hides when empty and no error
  const emptyPendingHtml = renderToStaticMarkup(
    createElement(pendingCapturesMod.PendingSupportCaptures, {
      revision: 0,
      initialSessionsForTest: [],
      onChanged: () => {},
    }),
  );
  assert.equal(emptyPendingHtml, '', 'PendingSupportCaptures must render null when empty and no error');

  // PendingSupportCaptures shows error alert when read fails
  const errPendingHtml = renderToStaticMarkup(
    createElement(pendingCapturesMod.PendingSupportCaptures, {
      revision: 0,
      initialSessionsForTest: [],
      initialErrorForTest: true,
      onChanged: () => {},
    }),
  );
  assert.match(errPendingHtml, /role="alert"/);

  // 2. RecordingBrowser renders "任务录屏" only once in visible heading (no inner duplicate)
  const recHtml = renderToStaticMarkup(
    createElement(recordingBrowserMod.RecordingBrowser, {
      revision: 0,
      initialItemsForTest: [],
    }),
  );
  const titleMatches = recHtml.match(/>任务录屏</g) ?? [];
  assert.equal(titleMatches.length, 1, `Expected single "任务录屏" heading, got ${titleMatches.length}`);

  // 3. StorageSettings main area: Data Directory + Task Recordings only; legacy support library collapsed by default
  const sampleInfo = {
    dataDirectory: 'C:/FGAA/data',
    configurationDirectory: 'C:/FGAA/configs',
    servants: 12,
    ces: 8,
    friends: 3,
  };
  const storageDefaultHtml = renderToStaticMarkup(
    createElement(storageSettingsMod.StorageSettings, {
      forceNativeForTest: true,
      initialInfoForTest: sampleInfo,
      initialPendingSessionsForTest: [],
      initialRecordingsForTest: [],
    }),
  );
  assert.match(storageDefaultHtml, /数据目录/);
  assert.match(storageDefaultHtml, /data-testid="recording-browser"/);
  assert.equal(storageDefaultHtml.includes('data-testid="pending-support-captures"'), false);
  assert.match(
    storageDefaultHtml,
    /data-testid="legacy-support-images-card"[^>]*>[\s\S]*?aria-expanded="false"/,
  );
  assert.match(storageDefaultHtml, /高级：旧版助战图片管理（FGA 兼容）/);
  assert.equal(storageDefaultHtml.includes('data-testid="support-server-tabs"'), false);
  assert.equal(storageDefaultHtml.includes('提取内置助战图片'), false);

  // 4. StorageSettings with pending captures pins PendingSupportCaptures BEFORE Data Directory, and expanding legacy card reveals all legacy tools
  const storagePendingExpandedHtml = renderToStaticMarkup(
    createElement(storageSettingsMod.StorageSettings, {
      forceNativeForTest: true,
      defaultLegacySupportOpen: true,
      initialInfoForTest: sampleInfo,
      initialPendingSessionsForTest: [
        { session: 'sess_1', count: 4, completedAt: Date.UTC(2026, 11, 28, 8, 0, 0) },
      ],
      initialRecordingsForTest: [],
    }),
  );
  assert.match(storagePendingExpandedHtml, /data-testid="pending-support-captures"/);
  assert.ok(
    storagePendingExpandedHtml.indexOf('pending-support-captures') <
      storagePendingExpandedHtml.indexOf('数据目录'),
    'PendingSupportCaptures must pin at top above Data Directory when batches exist',
  );
  assert.match(storagePendingExpandedHtml, /data-testid="support-server-tabs"/);
  assert.match(storagePendingExpandedHtml, /提取内置助战图片/);
  assert.match(storagePendingExpandedHtml, /导入图片/);
  assert.match(storagePendingExpandedHtml, /已保存的助战图片/);
});

test('Wave 3 i18n parity & UI design compliance across all 5 locales and modified files', async () => {
  const newFgaaKeys = [
    'recordings.countSummary',
    'globals.boost.slot',
    'globals.resetFieldNamed',
    'globals.serverScopeCompactTitle',
    'globals.serverScopeCompactHint',
    'globals.serverScopeExpandBtn',
    'globals.serverScopeCollapseBtn',
    'globals.fineTuneCountSubtitle',
    'globals.advancedCountSubtitle',
    'globals.fineTuneCustomTitle',
    'globals.fineTuneCustomSubtitle',
    'globals.fineTunePresets.title',
    'globals.fineTunePresets.stable.label',
    'globals.fineTunePresets.standard.label',
    'globals.fineTunePresets.fast.label',
    'globals.moreBattlePrefsTitle',
    'globals.moreBattlePrefsSubtitle',
    'globals.storageDirectorySectionTitle',
    'globals.pendingCapturesAlertDesc',
    'globals.legacySupportCardTitle',
    'globals.fieldHints.selected_boost_item',
    'globals.fieldHints.skip_servant_face_card_check',
    'globals.fieldHints.treat_support_like_own_servant',
    'ugcSettingsUi.subtitle',
    'ugcSettingsUi.defaultVoiceJpPriority',
    'ugcSettingsUi.voicePriorityLocalAsrFirst',
    'ugcSettingsUi.locScheduleCardTitle',
    'ugcSettingsUi.patCardTitle',
    'ugcSettingsUi.sourcesCardTitle',
    'ugcSettingsUi.testConnectivity',
    'ugcSettingsUi.proxyOverridePlaceholder',
    'sync.connection.testFirstHint',
    'sync.scopes.presetCoreTitle',
    'sync.scopes.presetFullTitle',
    'sync.scopes.customDetailsTitle',
    'sync.danger.sectionSubtitle',
  ];
  const newTranslationKeys = [
    'settings.generalStartupGroup',
    'settings.generalBehaviorGroup',
    'settings.generalAdvancedTitle',
    'settings.generalAdvancedSubtitle',
  ];

  for (const locale of ALL_LOCALES) {
    await mxuI18n.setLanguage(locale);
    for (const key of newFgaaKeys) {
      const val = mxuI18n.default.t(key, {
        ns: 'fgaa',
        count: 11,
        index: 1,
        name: 'Test',
        hours: 6,
        enabled: 5,
        total: 11,
        ok: 4,
        summary: 'default (CN)',
      });
      assert.ok(val && val !== key, `${locale}: fgaa key "${key}" missing`);
    }
    const boostField = mxuI18n.default.t('globals.fields.selected_boost_item', { ns: 'fgaa' });
    assert.equal(boostField.includes('-1'), false, `${locale}: selected_boost_item must not expose -1`);

    for (const key of newTranslationKeys) {
      const val = mxuI18n.default.t(key);
      assert.ok(val && val !== key, `${locale}: translation key "${key}" missing`);
    }
  }
  await mxuI18n.setLanguage('zh-CN');

  // UI token compliance: zero hardcoded neutral colors or bg-accent text-white
  const modifiedUiFiles = [
    'src/fgaa/GlobalSettingsPage.tsx',
    'src/fgaa/FineTuneField.tsx',
    'src/fgaa/StorageSettings.tsx',
    'src/fgaa/RecordingBrowser.tsx',
    'src/fgaa/PendingSupportCaptures.tsx',
    'src/components/settings/GeneralSection.tsx',
    'src/fgaa/sync/WebDavSyncSettingsPage.tsx',
    'src/fgaa/ugc/UgcSettingsSection.tsx',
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
      assert.equal(pattern.test(src), false, `${rel} must not contain ${pattern}`);
    }
  }
});
