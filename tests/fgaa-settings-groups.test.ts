import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import {
  globalDefaults,
  globalGroups,
  globalKeys,
  hiddenGlobalKeys,
} from '../src/fgaa/globalSettings';
import {
  chaldeaDefaults,
  chaldeaGroups,
  chaldeaKeys,
  chaldeaMirrorKeys,
  getChaldeaMirrorSummary,
  hiddenChaldeaKeys,
  setAllChaldeaMirrors,
  validateChaldeaSettings,
  type ChaldeaSettings,
} from '../src/fgaa/chaldeaSettings';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '..');

test('FGA categories expose only active settings once, hide superseded adaptive keys, and Chaldea exposes only the 4 active mirrors while keeping 14-key validation backwards compatible', () => {
  const visibleFields = Object.values(globalGroups).flat();
  assert.equal(new Set(visibleFields).size, visibleFields.length);
  assert.deepEqual(globalGroups.recognition, ['min_similarity', 'stage_counter_similarity']);
  assert.deepEqual(globalGroups.timing, ['wait_multiplier']);
  for (const hiddenKey of hiddenGlobalKeys) {
    assert.ok(!visibleFields.includes(hiddenKey), `Expected ${hiddenKey} to be hidden from UI`);
  }
  const allAccountedFields = [...visibleFields, ...hiddenGlobalKeys];
  assert.deepEqual([...allAccountedFields].sort(), [...globalKeys].sort());
  assert.equal(new Set(allAccountedFields).size, allAccountedFields.length);

  assert.equal(globalDefaults.mlb_similarity, 70);
  assert.equal(globalDefaults.skill_delay, 1000);
  assert.equal(globalDefaults.wait_before_turn, 500);
  assert.equal(globalDefaults.wait_before_cards, 4000);

  // Chaldea UI groups expose only the 4 real mirrors; all 10 dead Flutter toggles stay hidden.
  assert.deepEqual(Object.keys(chaldeaGroups), ['mirrors']);
  assert.deepEqual([...chaldeaGroups.mirrors], ['data', 'atlasApi', 'atlasAsset', 'api']);
  assert.deepEqual([...chaldeaMirrorKeys], ['data', 'atlasApi', 'atlasAsset', 'api']);
  assert.equal(hiddenChaldeaKeys.length, 10);

  const visibleChaldeaFields = Object.values(chaldeaGroups).flat();
  for (const hiddenKey of hiddenChaldeaKeys) {
    assert.ok(
      !visibleChaldeaFields.includes(hiddenKey as (typeof visibleChaldeaFields)[number]),
      `Expected legacy Chaldea key ${hiddenKey} to be hidden from UI`,
    );
  }
  const allChaldeaFields = [...visibleChaldeaFields, ...hiddenChaldeaKeys];
  assert.deepEqual([...allChaldeaFields].sort(), [...chaldeaKeys].sort());
  assert.equal(new Set(allChaldeaFields).size, allChaldeaFields.length);

  // Backwards-compatible 14-key serialization & strict wire validation.
  const allFalse = Object.fromEntries(chaldeaKeys.map((key) => [key, false])) as ChaldeaSettings;
  assert.deepEqual(validateChaldeaSettings(allFalse), allFalse);
  assert.deepEqual(validateChaldeaSettings({ ...chaldeaDefaults }), { ...chaldeaDefaults });
  for (const data of [{}, { ...allFalse, data: 'true' }, { ...allFalse, secrets: {} }]) {
    assert.throws(() => validateChaldeaSettings(data));
  }
});

test('Chaldea mirror helpers summarize all/partial/none states and toggle only the 4 active mirrors without mutating legacy keys', () => {
  const customLegacy: ChaldeaSettings = {
    ...chaldeaDefaults,
    autoUpdateData: false,
    updateDataBeforeStart: false,
    checkDataHash: false,
    forceOnline: true,
    alertUploadUserData: true,
    worker: false,
    autoResetFilter: true,
    enableMouseDrag: false,
    globalSelection: false,
    forceEdgeSwipePopGesture: true,
    data: true,
    atlasApi: true,
    atlasAsset: true,
    api: true,
  };

  assert.deepEqual(getChaldeaMirrorSummary(customLegacy), {
    enabledCount: 4,
    totalCount: 4,
    mode: 'all',
  });

  const allOff = setAllChaldeaMirrors(customLegacy, false);
  assert.deepEqual(getChaldeaMirrorSummary(allOff), {
    enabledCount: 0,
    totalCount: 4,
    mode: 'none',
  });
  for (const key of hiddenChaldeaKeys) {
    assert.equal(allOff[key], customLegacy[key], `Legacy key ${key} must not change on master toggle`);
  }

  const partial: ChaldeaSettings = { ...allOff, data: true, atlasAsset: true };
  assert.deepEqual(getChaldeaMirrorSummary(partial), {
    enabledCount: 2,
    totalCount: 4,
    mode: 'partial',
  });

  const allOnAgain = setAllChaldeaMirrors(partial, true);
  assert.deepEqual(getChaldeaMirrorSummary(allOnAgain), {
    enabledCount: 4,
    totalCount: 4,
    mode: 'all',
  });
  for (const key of hiddenChaldeaKeys) {
    assert.equal(
      allOnAgain[key],
      customLegacy[key],
      `Legacy key ${key} must remain preserved after re-enabling all mirrors`,
    );
  }
});

test('ChaldeaSettingsPage renders master CN mirror switch + default-collapsed 4-service overrides and removes all 10 dead Flutter switches and empty subpages', async () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });

  const server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-chaldea-settings-ui-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    appType: 'custom',
  });

  try {
    const mxuI18n = (await server.ssrLoadModule('/src/i18n/index.ts')) as typeof import('../src/i18n/index.ts');
    const fgaaI18n = (await server.ssrLoadModule('/src/fgaa/i18n.ts')) as typeof import('../src/fgaa/i18n.ts');
    await fgaaI18n.ensureFgaaLocaleLoaded('zh-CN');
    await mxuI18n.setLanguage('zh-CN');

    const { ChaldeaMirrorsSection, ChaldeaSettingsPage } = (await server.ssrLoadModule(
      '/src/fgaa/ChaldeaSettingsPage.tsx',
    )) as typeof import('../src/fgaa/ChaldeaSettingsPage.tsx');

    // 1. All-enabled default state: master switch ON, per-service card collapsed by default
    const allOnHtml = renderToStaticMarkup(
      React.createElement(ChaldeaMirrorsSection, {
        values: { ...chaldeaDefaults },
        onToggleAll: () => {},
        onToggleKey: () => {},
      }),
    );
    assert.match(allOnHtml, /优先使用国内加速镜像/);
    assert.match(allOnHtml, /role="switch"[^>]*aria-checked="true"[^>]*aria-label="优先使用国内加速镜像"/);
    assert.match(allOnHtml, /按服务单独指定镜像源/);
    assert.match(allOnHtml, /aria-expanded="false"/);
    assert.doesNotMatch(allOnHtml, /自定义混合线路/);
    assert.doesNotMatch(allOnHtml, /aria-label="游戏数据镜像"/);

    // 2. All-disabled state (0/4): master switch unchecked, no partial banner
    const allOffValues = setAllChaldeaMirrors({ ...chaldeaDefaults }, false);
    const allOffHtml = renderToStaticMarkup(
      React.createElement(ChaldeaMirrorsSection, {
        values: allOffValues,
        onToggleAll: () => {},
        onToggleKey: () => {},
      }),
    );
    assert.match(allOffHtml, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="优先使用国内加速镜像"/);
    assert.match(allOffHtml, /0\/4/);
    assert.doesNotMatch(allOffHtml, /自定义混合线路/);

    // 3. Partial state (2/4): master switch unchecked + clear partial status explanation
    const partialValues: ChaldeaSettings = {
      ...chaldeaDefaults,
      data: true,
      atlasApi: false,
      atlasAsset: true,
      api: false,
    };
    const partialHtml = renderToStaticMarkup(
      React.createElement(ChaldeaMirrorsSection, {
        values: partialValues,
        onToggleAll: () => {},
        onToggleKey: () => {},
      }),
    );
    assert.match(partialHtml, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="优先使用国内加速镜像"/);
    assert.match(partialHtml, /role="status"/);
    assert.match(partialHtml, /2\/4/);
    assert.match(partialHtml, /自定义混合线路/);

    // 4. Expanded per-service collapsible card renders exactly the 4 real mirror switches and none of the 10 dead switches
    const expandedHtml = renderToStaticMarkup(
      React.createElement(ChaldeaMirrorsSection, {
        values: partialValues,
        defaultPerServiceOpen: true,
        onToggleAll: () => {},
        onToggleKey: () => {},
      }),
    );
    assert.match(expandedHtml, /aria-expanded="true"/);
    assert.match(expandedHtml, /role="switch"[^>]*aria-checked="true"[^>]*aria-label="游戏数据镜像"/);
    assert.match(expandedHtml, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="Atlas API 镜像"/);
    assert.match(expandedHtml, /role="switch"[^>]*aria-checked="true"[^>]*aria-label="Atlas 图片资源镜像"/);
    assert.match(expandedHtml, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="Chaldea API 镜像"/);

    const deadLabels = [
      '自动更新数据',
      '启动前更新数据',
      '校验数据文件',
      '强制在线模式',
      '上传用户数据前提示',
      '自动重置筛选',
      '允许鼠标拖动',
      '全局文本选择',
      '边缘滑动返回',
      'Chaldea Worker 镜像',
    ];
    for (const label of deadLabels) {
      assert.doesNotMatch(expandedHtml, new RegExp(label), `Dead switch "${label}" must not render`);
    }

    // 5. Full ChaldeaSettingsPage preserves cache update + account + voice rows, and drops dead subpages
    const pageHtml = renderToStaticMarkup(
      React.createElement(ChaldeaSettingsPage, { active: false, embedded: true }),
    );
    assert.match(pageHtml, /原生图鉴数据缓存/);
    assert.match(pageHtml, /检查更新/);
    assert.match(pageHtml, /id="chaldea-nav-account"/);
    assert.match(pageHtml, /id="chaldea-nav-voice"/);
    for (const deadId of ['chaldea-nav-updates', 'chaldea-nav-filters', 'chaldea-nav-interaction', 'chaldea-nav-mirrors']) {
      assert.doesNotMatch(pageHtml, new RegExp(deadId), `Dead subpage nav row ${deadId} must not exist`);
    }
    for (const label of deadLabels) {
      assert.doesNotMatch(pageHtml, new RegExp(label), `Dead switch "${label}" must not render on ChaldeaSettingsPage`);
    }
  } finally {
    await server.close();
  }
});

test('ProductSettingsPage mounts maintenance components cleanly without removed NavigationOtaSettingsSection', () => {
  const source = readFileSync(resolve(mxuRoot, 'src/fgaa/ProductSettingsPage.tsx'), 'utf8');
  assert.doesNotMatch(source, /NavigationPacksSettingsPage|NavigationOtaSettingsSection/);
  assert.match(source, /<AutomationComponentPanel\s*\/>/);
  assert.match(source, /<AndroidRuntimeStatusPanel\s+mode="maintenance"\s*\/>/);
});
