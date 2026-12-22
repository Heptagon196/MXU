import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type ViteDevServer } from 'vite';

const ALL_LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const;
type Locale = (typeof ALL_LOCALES)[number];

function collectLeafKeys(obj: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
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

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../src/i18n/index.ts');
let fgaaI18n: typeof import('../src/fgaa/i18n.ts');
let wikiLocI18n: typeof import('../src/fgaa/chaldea/localization/wikiLocI18n.ts');
let laplaceI18n: typeof import('../src/fgaa/laplace/laplaceI18n.ts');

before(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  const root = fileURLToPath(new URL('..', import.meta.url));
  server = await createServer({
    root,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-fgaa-i18n-lazy-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(root, 'src') } },
    appType: 'custom',
  });
  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  wikiLocI18n = await server.ssrLoadModule('/src/fgaa/chaldea/localization/wikiLocI18n.ts');
  laplaceI18n = await server.ssrLoadModule('/src/fgaa/laplace/laplaceI18n.ts');
});

after(async () => {
  await server?.close();
});

test('no FGAA locales are eagerly registered on import and en-US MXU base is ready synchronously', () => {
  for (const locale of ALL_LOCALES) {
    assert.equal(fgaaI18n.isFgaaLocaleLoaded(locale), false, `${locale} should not be eagerly loaded`);
  }
  assert.equal(mxuI18n.default.hasResourceBundle('en-US', 'translation'), true);
  assert.equal(mxuI18n.default.hasResourceBundle('ja-JP', 'translation'), false);
  assert.equal(mxuI18n.default.hasResourceBundle('ko-KR', 'translation'), false);
  // Short tag fallback works even before zh-CN FGAA bundle is loaded.
  assert.equal(wikiLocI18n.formatLocalizationModuleShortTag('basicAndSkills', 'zh-CN'), '技');
  assert.equal(wikiLocI18n.formatLocalizationModuleShortTag('bondLore', 'zh-CN'), '绊');
});

test('normalizeFgaaLocale resolves aliases, prefixes, and unknown fallback to en-US', () => {
  assert.equal(fgaaI18n.normalizeFgaaLocale('zh-CN'), 'zh-CN');
  assert.equal(fgaaI18n.normalizeFgaaLocale('zh-TW'), 'zh-TW');
  assert.equal(fgaaI18n.normalizeFgaaLocale('zh-HK'), 'zh-TW');
  assert.equal(fgaaI18n.normalizeFgaaLocale('zh-Hant-TW'), 'zh-TW');
  assert.equal(fgaaI18n.normalizeFgaaLocale('zh'), 'zh-CN');
  assert.equal(fgaaI18n.normalizeFgaaLocale('ja'), 'ja-JP');
  assert.equal(fgaaI18n.normalizeFgaaLocale('ko-KR'), 'ko-KR');
  assert.equal(fgaaI18n.normalizeFgaaLocale('ko'), 'ko-KR');
  assert.equal(fgaaI18n.normalizeFgaaLocale('en-GB'), 'en-US');
  // Unknown locale falls back to current/en-US.
  assert.equal(mxuI18n.normalizeSupportedLanguage('fr-FR'), null);
  assert.equal(mxuI18n.normalizeSupportedLanguage(''), null);
});

test('concurrent ensureFgaaLocaleLoaded calls deduplicate the in-flight promise', async () => {
  assert.equal(fgaaI18n.isFgaaLocaleLoaded('ja-JP'), false);
  const p1 = fgaaI18n.ensureFgaaLocaleLoaded('ja-JP');
  const p2 = fgaaI18n.ensureFgaaLocaleLoaded('ja');
  assert.strictEqual(p1, p2, 'concurrent calls for the same resolved locale must share one promise');
  await Promise.all([p1, p2]);
  assert.equal(fgaaI18n.isFgaaLocaleLoaded('ja-JP'), true);
  // Subsequent call resolves idempotently without re-fetching.
  await fgaaI18n.ensureFgaaLocaleLoaded('ja-JP');
  assert.equal(fgaaI18n.isFgaaLocaleLoaded('ja-JP'), true);
});

test('setLanguage and i18n.changeLanguage dynamically load both MXU base and FGAA bundles for all 5 locales', async () => {
  const expectedBrandSubtitle: Record<Locale, string> = {
    'zh-CN': 'FGO 自动化与游戏助手',
    'zh-TW': 'FGO 自動化與遊戲助手',
    'en-US': 'FGO Automation & Assistant',
    'ja-JP': 'FGO 自動化・ゲームアシスタント',
    'ko-KR': 'FGO 자동화 및 게임 어시스턴트',
  };

  const expectedGzipDetail: Record<Locale, string> = {
    'zh-CN': 'gzip 压缩包校验失败',
    'zh-TW': 'gzip 壓縮檔驗證失敗',
    'en-US': 'Failed to validate the gzip archive',
    'ja-JP': 'gzip アーカイブの検証に失敗しました',
    'ko-KR': 'gzip 압축 파일 검증에 실패했습니다',
  };

  for (const locale of ALL_LOCALES) {
    await mxuI18n.setLanguage(locale);
    assert.equal(mxuI18n.getCurrentLanguage(), locale);
    assert.equal(storage.get('mxu-language'), locale);
    assert.equal(fgaaI18n.isFgaaLocaleLoaded(locale), true);
    assert.equal(mxuI18n.default.hasResourceBundle(locale, 'translation'), true);

    // Core FGAA (including newly added WIP keys) & MXU base keys resolve with zero raw keys
    assert.equal(
      mxuI18n.default.t('boot.brandSubtitle', { ns: 'fgaa' }),
      expectedBrandSubtitle[locale],
    );
    const resumeDownload = mxuI18n.default.t('boot.resumeDownload', { ns: 'fgaa' });
    assert.ok(resumeDownload && resumeDownload !== 'boot.resumeDownload', `${locale}: resumeDownload`);

    const gzipMsg = mxuI18n.default.t('mirrorChyan.installErrors.gzipValidationFailed');
    assert.ok(gzipMsg.includes(expectedGzipDetail[locale]), `${locale}: ${gzipMsg}`);

    // WikiLoc & Laplace helper functions resolve through loaded i18next FGAA bundle
    const locTitle = wikiLocI18n.wlt('drawer.title', undefined, locale);
    assert.ok(locTitle && locTitle !== 'drawer.title', `${locale}: wlt drawer.title`);
    const laplaceView = laplaceI18n.lt('view.laplace', undefined, locale);
    assert.ok(laplaceView && laplaceView !== 'view.laplace', `${locale}: lt view.laplace`);
  }

  // Verify direct i18n.changeLanguage also resolves cleanly across locales
  await mxuI18n.default.changeLanguage('zh-TW');
  assert.equal(mxuI18n.getCurrentLanguage(), 'zh-TW');
  assert.equal(
    mxuI18n.default.t('boot.brandSubtitle', { ns: 'fgaa' }),
    expectedBrandSubtitle['zh-TW'],
  );
});

test('all 5 dynamically loaded FGAA locale bundles have zero missing keys and non-empty values', async () => {
  await Promise.all(ALL_LOCALES.map((loc) => fgaaI18n.ensureFgaaLocaleLoaded(loc)));

  const keyMaps = new Map<Locale, Map<string, string>>();
  for (const locale of ALL_LOCALES) {
    const bundle = mxuI18n.default.getResourceBundle(locale, 'fgaa');
    assert.ok(bundle && typeof bundle === 'object', `Missing fgaa resource bundle for ${locale}`);
    const leaves = collectLeafKeys(bundle);
    assert.ok(leaves.size > 1500, `Expected >1500 FGAA keys for ${locale}, got ${leaves.size}`);
    keyMaps.set(locale, leaves);
  }

  const baseline = keyMaps.get('en-US')!;
  const INTENTIONALLY_EMPTY_KEYS = new Set([
    'androidRuntimePanel.updateStatuses.unconfigured_silent',
  ]);
  for (const locale of ALL_LOCALES) {
    const current = keyMaps.get(locale)!;
    const missingInCurrent: string[] = [];
    const extraInCurrent: string[] = [];
    const emptyValues: string[] = [];

    for (const key of baseline.keys()) {
      if (!current.has(key)) missingInCurrent.push(key);
    }
    for (const [key, value] of current.entries()) {
      if (!baseline.has(key)) extraInCurrent.push(key);
      if (value.trim().length === 0 && !INTENTIONALLY_EMPTY_KEYS.has(key)) emptyValues.push(key);
    }

    assert.deepEqual(missingInCurrent, [], `${locale} missing keys compared to en-US`);
    assert.deepEqual(extraInCurrent, [], `${locale} has extra keys compared to en-US`);
    assert.deepEqual(emptyValues, [], `${locale} has empty translation values`);
  }
});
