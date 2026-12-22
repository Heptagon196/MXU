import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'vite';
import type { MxuConfig } from '../src/types/config.ts';

async function createThemeHarness(options: { desktop: boolean; prefersDark?: boolean }) {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  const appliedCssProps: Array<Record<string, string>> = [];
  let currentProps: Record<string, string> = {};
  const classState = { dark: false };
  const windowObj = Object.assign(new EventTarget(), {
    location: { protocol: 'http:', hostname: 'localhost', host: 'localhost' },
    localStorage: storage,
    matchMedia: () => ({ matches: options.prefersDark === true }),
  });
  const documentObj = {
    documentElement: {
      classList: {
        toggle(name: string, force?: boolean) {
          if (name === 'dark') {
            classState.dark = force ?? !classState.dark;
          }
        },
        contains(name: string) {
          return name === 'dark' ? classState.dark : false;
        },
      },
      style: {
        setProperty(prop: string, value: string) {
          currentProps[prop] = value;
          if (prop === '--color-accent') {
            appliedCssProps.push({ ...currentProps });
          }
        },
      },
    },
  };
  for (const [key, value] of Object.entries({
    window: windowObj,
    document: documentObj,
    localStorage: storage,
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = fileURLToPath(new URL('..', import.meta.url));
  const server = await createServer({
    root,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-theme-boot-tests-${process.pid}-${Math.random().toString(36).slice(2)}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(root, 'src') } },
  });
  await server.ssrLoadModule('/src/utils/logger.ts');
  if (options.desktop) {
    Object.assign(windowObj, { __TAURI__: {} });
  }
  const themes: typeof import('../src/themes/index.ts') =
    await server.ssrLoadModule('/src/themes/index.ts');
  const bootCache: typeof import('../src/themes/bootCache.ts') =
    await server.ssrLoadModule('/src/themes/bootCache.ts');
  const store: typeof import('../src/stores/appStore.ts') =
    await server.ssrLoadModule('/src/stores/appStore.ts');

  return {
    data,
    storage,
    appliedCssProps,
    currentProps,
    classState,
    themes,
    bootCache,
    store,
    async close() {
      store.useAppStore.getState().setConfigPersistenceReady(false);
      await server.close();
    },
  };
}

test('first-ever desktop boot hydrates deepsea before App mount and never flashes emerald when config loads', async () => {
  const h = await createThemeHarness({ desktop: true, prefersDark: false });
  try {
    assert.equal(h.themes.hasAppliedTheme(), false);

    // Step 1: mountApp runs hydrateInitialTheme() before ProductShell first paint.
    const hydrated = h.bootCache.hydrateInitialTheme({
      isTauriEnv: true,
      storage: h.storage,
      applyStore: ({ theme, accentColor }) => {
        h.store.useAppStore.setState({ theme, accentColor });
      },
    });
    assert.equal(hydrated.source, 'fallback');
    assert.equal(hydrated.theme, 'system');
    assert.equal(hydrated.accentColor, 'deepsea');
    assert.equal(h.themes.hasAppliedTheme(), true);
    assert.equal(h.themes.getCurrentAccent(), 'deepsea');
    assert.equal(h.store.useAppStore.getState().accentColor, 'deepsea');
    assert.equal(h.store.useAppStore.getState().configPersistenceReady, false);

    // Step 2: pathsReady turns true later and <App /> mounts: hasAppliedTheme() guards against clobbering.
    if (!h.themes.hasAppliedTheme()) {
      h.bootCache.hydrateInitialTheme();
    }
    assert.equal(h.themes.getCurrentAccent(), 'deepsea');

    // Step 3: Rust default_config() arrives (no accentColor field) -> importConfig resolves deepsea & writes cache.
    const rustDefaultConfig: MxuConfig = {
      version: '1.0',
      instances: [],
      settings: {
        theme: 'system',
        language: 'system',
      },
    };
    h.store.useAppStore.getState().importConfig(rustDefaultConfig);
    assert.equal(h.themes.getCurrentAccent(), 'deepsea');

    // Verify emerald (#008B45) was NEVER applied at any step during boot!
    const allAppliedAccents = h.appliedCssProps.map((snap) => snap['--color-accent']);
    assert.ok(allAppliedAccents.length >= 2);
    assert.ok(
      allAppliedAccents.every((hex) => hex === '#1A4A8E'),
      `Expected only deepsea (#1A4A8E), saw: ${allAppliedAccents.join(', ')}`,
    );

    const cached = h.bootCache.loadThemeBootCache(h.storage);
    assert.deepEqual(cached, {
      version: 1,
      theme: 'system',
      accentColor: 'deepsea',
    });
  } finally {
    await h.close();
  }
});

test('returning desktop user with dark mode and custom accent hydrates immediately from boot cache without flash', async () => {
  const h = await createThemeHarness({ desktop: true, prefersDark: false });
  try {
    const customAccent = {
      id: 'custom-sakura',
      name: 'sakura-custom',
      label: {
        'zh-CN': '樱花粉',
        'zh-TW': '櫻花粉',
        'en-US': 'Sakura',
        'ja-JP': 'サクラ',
        'ko-KR': '사쿠라',
      },
      colors: {
        default: '#D9468F',
        hover: '#BE3479',
        light: '#FCE7F3',
        lightDark: '#4A1533',
      },
    };

    // Simulate previous session saving dark + custom accent via importConfig.
    h.store.useAppStore.getState().importConfig({
      version: '1.0',
      instances: [],
      settings: {
        theme: 'dark',
        accentColor: customAccent.name,
        language: 'zh-CN',
      },
      customAccents: [customAccent],
    });
    const rawCached = h.storage.getItem(h.bootCache.THEME_BOOT_CACHE_KEY);
    assert.ok(rawCached);

    // Next cold boot in a fresh harness with the persisted boot cache.
    const h2 = await createThemeHarness({ desktop: true, prefersDark: false });
    try {
      h2.storage.setItem(h2.bootCache.THEME_BOOT_CACHE_KEY, rawCached);
      const hydrated = h2.bootCache.hydrateInitialTheme({
        isTauriEnv: true,
        storage: h2.storage,
        applyStore: ({ theme, accentColor }) => {
          h2.store.useAppStore.setState({ theme, accentColor });
        },
      });
      assert.equal(hydrated.source, 'cache');
      assert.equal(hydrated.theme, 'dark');
      assert.equal(hydrated.accentColor, customAccent.name);
      assert.equal(h2.classState.dark, true);
      assert.equal(h2.currentProps['--color-accent'], '#D9468F');
      assert.equal(h2.themes.hasAppliedTheme(), true);
    } finally {
      await h2.close();
    }
  } finally {
    await h.close();
  }
});

test('desktop mode ignores WebUI appearance storage while WebUI mode prioritizes it and corrupt boot cache falls back safely', async () => {
  const h = await createThemeHarness({ desktop: true, prefersDark: true });
  try {
    h.storage.setItem(
      'mxu-webui-appearance',
      JSON.stringify({ theme: 'light', accentColor: 'lava', skinId: 'default' }),
    );
    h.storage.setItem(h.bootCache.THEME_BOOT_CACHE_KEY, '{corrupt json');

    // Desktop ignores mxu-webui-appearance and recovers cleanly from corrupt cache.
    const desktopResult = h.bootCache.hydrateInitialTheme({
      isTauriEnv: true,
      storage: h.storage,
    });
    assert.equal(desktopResult.source, 'fallback');
    assert.equal(desktopResult.theme, 'system');
    assert.equal(desktopResult.accentColor, 'deepsea');
    assert.equal(h.classState.dark, true);

    // WebUI respects mxu-webui-appearance.
    const webResult = h.bootCache.hydrateInitialTheme({
      isTauriEnv: false,
      storage: h.storage,
    });
    assert.equal(webResult.source, 'webui');
    assert.equal(webResult.theme, 'light');
    assert.equal(webResult.accentColor, 'lava');
    assert.equal(h.classState.dark, false);
  } finally {
    await h.close();
  }
});
