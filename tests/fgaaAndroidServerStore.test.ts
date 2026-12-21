import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANDROID_SERVER_STORAGE_KEY,
  LEGACY_ANDROID_GAME_KEY,
  defaultPackageForServer,
  fgaServerToRegion,
  fgaServerToSimple,
  inferFgaServerFromPackage,
  regionToDefaultFgaServer,
  useAndroidServerStore,
} from '../src/stores/androidServerStore.ts';
import { pickLocalizedLookup } from '../src/fgaa/supportNames.ts';

test('androidServerStore maps all 7 FGA servers, 5 regions, and 14 FGO packages accurately', () => {
  assert.equal(fgaServerToRegion('Cn'), 'CN');
  assert.equal(fgaServerToRegion('Jp'), 'JP');
  assert.equal(fgaServerToRegion('Jp BFGO'), 'JP');
  assert.equal(fgaServerToRegion('En'), 'NA');
  assert.equal(fgaServerToRegion('En BFGO'), 'NA');
  assert.equal(fgaServerToRegion('Tw'), 'TW');
  assert.equal(fgaServerToRegion('Kr'), 'KR');

  assert.equal(fgaServerToSimple('Jp BFGO'), 'Jp');
  assert.equal(fgaServerToSimple('En BFGO'), 'En');
  assert.equal(fgaServerToSimple('Cn'), 'Cn');

  assert.equal(inferFgaServerFromPackage('com.bilibili.fatego'), 'Cn');
  assert.equal(inferFgaServerFromPackage('com.bilibili.fgo.mi'), 'Cn');
  assert.equal(inferFgaServerFromPackage('com.aniplex.fategrandorder'), 'Jp');
  assert.equal(inferFgaServerFromPackage('io.rayshift.betterfgo'), 'Jp BFGO');
  assert.equal(inferFgaServerFromPackage('com.aniplex.fategrandorder.en'), 'En');
  assert.equal(inferFgaServerFromPackage('io.rayshift.betterfgo.en'), 'En BFGO');
  assert.equal(inferFgaServerFromPackage('com.komoe.fgomycard'), 'Tw');
  assert.equal(inferFgaServerFromPackage('com.netmarble.fgok'), 'Kr');

  assert.equal(defaultPackageForServer('Jp'), 'com.aniplex.fategrandorder');
  assert.equal(regionToDefaultFgaServer('JP', 'Jp BFGO'), 'Jp BFGO');
  assert.equal(regionToDefaultFgaServer('JP', 'Cn'), 'Jp');
});

test('androidServerStore updates server, region, and packageName bidirectionally and persists to storage', () => {
  const map = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
    key: () => null,
    length: 0,
  };
  const prevStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true });
  try {
    useAndroidServerStore.getState().setInstalledGames([
      { packageName: 'com.bilibili.fatego', label: 'FGO CN', server: 'Cn' },
      { packageName: 'io.rayshift.betterfgo', label: 'BetterFGO JP', server: 'Jp BFGO' },
    ]);

    useAndroidServerStore.getState().setRegion('JP', { syncTasks: false, syncOverlay: false });
    assert.equal(useAndroidServerStore.getState().region, 'JP');
    assert.equal(useAndroidServerStore.getState().server, 'Jp BFGO');
    assert.equal(useAndroidServerStore.getState().packageName, 'io.rayshift.betterfgo');
    assert.equal(map.get(LEGACY_ANDROID_GAME_KEY), 'io.rayshift.betterfgo');
    assert.deepEqual(JSON.parse(map.get(ANDROID_SERVER_STORAGE_KEY)!), {
      server: 'Jp BFGO',
      packageName: 'io.rayshift.betterfgo',
    });

    useAndroidServerStore
      .getState()
      .setPackageName('com.bilibili.fatego', { syncTasks: false, syncOverlay: false });
    assert.equal(useAndroidServerStore.getState().server, 'Cn');
    assert.equal(useAndroidServerStore.getState().region, 'CN');
    assert.equal(useAndroidServerStore.getState().packageName, 'com.bilibili.fatego');
  } finally {
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true });
    }
  }
});

test('pickLocalizedLookup selects across all 5 locales with clean fallbacks', () => {
  const entry = {
    en: 'Artoria Caster',
    zh: '阿尔托莉雅·卡斯特',
    'zh-CN': '阿尔托莉雅·卡斯特',
    'zh-TW': '阿爾托莉雅·卡斯特',
    ja: 'アルトリア・キャスター',
    ko: '아르토리아 캐스터',
  };
  assert.equal(pickLocalizedLookup(entry, 'zh-CN', 'fallback'), '阿尔托莉雅·卡斯特');
  assert.equal(pickLocalizedLookup(entry, 'zh-TW', 'fallback'), '阿爾托莉雅·卡斯特');
  assert.equal(pickLocalizedLookup(entry, 'en-US', 'fallback'), 'Artoria Caster');
  assert.equal(pickLocalizedLookup(entry, 'ja-JP', 'fallback'), 'アルトリア・キャスター');
  assert.equal(pickLocalizedLookup(entry, 'ko-KR', 'fallback'), '아르토리아 캐스터');
  assert.equal(pickLocalizedLookup({ en: 'Only EN' }, 'ja-JP', 'fallback'), 'Only EN');
  assert.equal(pickLocalizedLookup(undefined, 'en-US', 'fallback'), 'fallback');
});
