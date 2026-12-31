import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type ViteDevServer } from 'vite';

const ALL_LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'] as const;
const EXPECTED_COLOR_KEYS = [
  'bgPrimary',
  'bgSecondary',
  'bgTertiary',
  'bgHover',
  'textPrimary',
  'textSecondary',
  'textMuted',
  'border',
  'accent',
  'onAccent',
  'error',
  'warning',
  'success',
] as const;
const EXPECTED_STRING_KEYS = [
  'modeTitle',
  'presetsTab',
  'currentPageTab',
  'start',
  'close',
  'openApp',
  'detecting',
  'resetLimits',
  'noPresets',
  'noMatchingConfig',
  'startFailedTitle',
  'configChanged',
  'launchFailedDetail',
  'invalidNumber',
  'pause',
  'resume',
  'pausePending',
  'stop',
  'stopAfterRun',
  'cancelStopAfterRun',
  'stopAfterRunArmed',
  'runsLabel',
  'refillsLabel',
  'ceDropsLabel',
  'remoteConnected',
  'remoteRoleObserver',
  'remoteRoleTuner',
  'remoteRoleOperator',
  'remoteDisconnectDesc',
  'dragControls',
  'searchPlaceholder',
  'noSearchResults',
  'battleConfigs',
  'utilityModes',
  'recentTag',
  'lastStopNotice',
  'backToLauncher',
  'detectedPrefix',
  'rescanPage',
  'noExtraOptionsHint',
  'decreaseField',
  'increaseField',
  'clearSearch',
  'unsupportedMode',
  'serverMismatchTitle',
  'serverMismatchWarning',
  'serverMismatchConfirm',
  'sqConfirmTitle',
  'sqConfirmWarning',
  'sqConfirmAction',
  'noSavedPresets',
  'preparing',
  'serverChangedError',
  'foregroundLostError',
  'capsuleResume',
  'capsuleStopAfterRun',
  'capsuleStop',
  'capsuleOpenApp',
  'startWithRuns',
  'stopAfterRunPending',
  'noBattleConfigsHint',
  'moreConditions',
  'otherToolsEntry',
] as const;
const REMOVED_DEPRECATED_STRING_KEYS = [
  'cancel',
  'retry',
  'detectPage',
  'cancelDetection',
  'manualChoose',
  'chooseConfig',
  'otherFunctions',
  'serverLabel',
  'autoDetectedServer',
  'detectionConfirm',
  'detectionFailed',
  'detectedFallback',
  'quickLaunch',
] as const;
const EXPECTED_SERVERS = ['Cn', 'Tw', 'Jp', 'Jp BFGO', 'En', 'En BFGO', 'Kr'] as const;
const EXPECTED_MODES = [
  'Battle',
  'FP',
  'Lottery',
  'PresentBox',
  'CEBomb',
  'ServantLevel',
  'SupportImageMaker',
  'Navigate',
  'StartGame',
] as const;

let server: ViteDevServer;
let overlayAppearance: typeof import('../../src/fgaa/overlayAppearance.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let themes: typeof import('../../src/themes/index.ts');

before(async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  server = await createServer({
    root,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-overlay-appearance-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    resolve: { alias: { '@': join(root, 'src') } },
    appType: 'custom',
  });
  overlayAppearance = await server.ssrLoadModule('/src/fgaa/overlayAppearance.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  themes = await server.ssrLoadModule('/src/themes/index.ts');
});

after(async () => {
  await server?.close();
});

test('resolveCssColorToHex normalizes hex, rgb/rgba, and falls back on transparent or invalid values', () => {
  const { resolveCssColorToHex } = overlayAppearance;
  assert.equal(resolveCssColorToHex('#ABC', '#000000'), '#aabbcc');
  assert.equal(resolveCssColorToHex('1A4A8E', '#000000'), '#1a4a8e');
  assert.equal(resolveCssColorToHex('#1a4a8eff', '#000000'), '#1a4a8e');
  assert.equal(resolveCssColorToHex('#1a4a8e00', '#112233'), '#112233');
  assert.equal(resolveCssColorToHex('#abcd', '#000000'), '#aabbcc');
  assert.equal(resolveCssColorToHex('#abc0', '#112233'), '#112233');
  assert.equal(resolveCssColorToHex('rgb(25, 28, 33)', '#000000'), '#191c21');
  assert.equal(resolveCssColorToHex('rgba(26, 74, 142, 0.9)', '#000000'), '#1a4a8e');
  assert.equal(resolveCssColorToHex('rgb(246 247 249 / 1)', '#000000'), '#f6f7f9');
  assert.equal(resolveCssColorToHex('rgb(100%, 0%, 50%)', '#000000'), '#ff0080');
  assert.equal(resolveCssColorToHex('rgba(0, 0, 0, 0)', '#24282f'), '#24282f');
  assert.equal(resolveCssColorToHex('transparent', '#24282f'), '#24282f');
  assert.equal(resolveCssColorToHex('', '#24282f'), '#24282f');
  assert.equal(resolveCssColorToHex('not-a-color', '#24282f'), '#24282f');
});

test('buildOverlayAppearance resolves mode/accent JSON fallbacks and pearl onAccent contrast', () => {
  const darkDeepsea = overlayAppearance.buildOverlayAppearance({
    mode: 'dark',
    accent: 'deepsea',
    language: 'en-US',
  });
  assert.equal(darkDeepsea.dark, true);
  assert.equal(darkDeepsea.language, 'en-US');
  assert.equal(darkDeepsea.colors.bgPrimary, '#191c21');
  assert.equal(darkDeepsea.colors.bgSecondary, '#24282f');
  assert.equal(darkDeepsea.colors.accent, '#1a4a8e');
  assert.equal(darkDeepsea.colors.onAccent, '#ffffff');
  assert.equal(darkDeepsea.colors.error, '#ef4444');
  assert.equal(darkDeepsea.colors.warning, '#f59e0b');

  // Pearl is a light accent (#d1d5db); onAccent MUST be dark ink, never #ffffff.
  const lightPearl = overlayAppearance.buildOverlayAppearance({
    mode: 'light',
    accent: 'pearl',
    language: 'en-US',
  });
  assert.equal(lightPearl.dark, false);
  assert.equal(lightPearl.colors.bgPrimary, '#f6f7f9');
  assert.equal(lightPearl.colors.accent, '#d1d5db');
  assert.equal(lightPearl.colors.onAccent, '#1b2532');

  // Computed rgb(...) CSS styles take precedence over fallback JSON.
  const customStyle = {
    getPropertyValue: (name: string) =>
      ({
        '--color-bg-primary': 'rgb(10, 20, 30)',
        '--color-accent': 'rgb(209, 213, 219)',
        '--color-border': '#445566',
      })[name] ?? '',
  };
  const computed = overlayAppearance.buildOverlayAppearance({
    mode: 'dark',
    accent: 'deepsea',
    style: customStyle,
    language: 'en-US',
  });
  assert.equal(computed.colors.bgPrimary, '#0a141e');
  assert.equal(computed.colors.accent, '#d1d5db');
  // Fallback onAccent is recomputed from resolvedAccent when --color-on-accent is unset.
  assert.equal(computed.colors.onAccent, '#1b2532');
  assert.equal(computed.colors.border, '#445566');
});

test('onThemeApplied notifies subscribers on applyTheme and supports unsubscribe', () => {
  const vars = new Map<string, string>();
  const classes = new Set<string>();
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    documentElement: {
      classList: {
        toggle: (name: string, force?: boolean) => {
          if (force) classes.add(name);
          else classes.delete(name);
        },
        contains: (name: string) => classes.has(name),
      },
      style: {
        setProperty: (k: string, v: string) => vars.set(k, v),
        getPropertyValue: (k: string) => vars.get(k) ?? '',
      },
    },
  };

  try {
    const events: Array<[string, string]> = [];
    const unsubscribe = themes.onThemeApplied((mode, accent) => {
      events.push([mode, accent]);
    });

    themes.applyTheme('dark', 'emerald');
    assert.deepEqual(events, [['dark', 'emerald']]);

    const snapshot = overlayAppearance.buildOverlayAppearance({ language: 'en-US' });
    assert.equal(snapshot.dark, true);
    assert.equal(snapshot.colors.bgSecondary, '#24282f');
    assert.equal(snapshot.colors.accent, vars.get('--color-accent')?.toLowerCase());

    unsubscribe();
    themes.applyTheme('light', 'deepsea');
    assert.deepEqual(events, [['dark', 'emerald']]);
  } finally {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  }
});

test('all 5 locales produce complete wire-contract appearance JSON under 32768 bytes', async () => {
  await Promise.all(ALL_LOCALES.map((loc) => fgaaI18n.ensureFgaaLocaleLoaded(loc)));

  const seenModeTitles = new Set<string>();
  for (const locale of ALL_LOCALES) {
    const appearance = overlayAppearance.buildOverlayAppearance({
      mode: 'dark',
      accent: 'deepsea',
      language: locale,
    });
    assert.equal(appearance.language, locale);

    for (const colorKey of EXPECTED_COLOR_KEYS) {
      assert.match(
        appearance.colors[colorKey],
        /^#[0-9a-f]{6}$/,
        `${locale} colors.${colorKey} must be #rrggbb`,
      );
    }

    for (const key of EXPECTED_STRING_KEYS) {
      const value = appearance.strings[key];
      assert.equal(typeof value, 'string', `${locale} strings.${key} must be string`);
      assert.ok(value.trim().length > 0, `${locale} strings.${key} must not be empty`);
      assert.ok(!value.startsWith('overlay.'), `${locale} strings.${key} leaked raw key`);
    }

    // O-P2-3: Ensure cleaned deprecated sync keys are never emitted
    const stringRecord = appearance.strings as unknown as Record<string, unknown>;
    for (const removedKey of REMOVED_DEPRECATED_STRING_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(stringRecord, removedKey),
        false,
        `${locale} should not emit deprecated key ${removedKey}`,
      );
    }

    assert.ok(
      appearance.strings.invalidNumber.includes('%1$d') &&
        appearance.strings.invalidNumber.includes('%2$d'),
      `${locale} invalidNumber must keep %1$d and %2$d placeholders`,
    );
    assert.ok(
      appearance.strings.decreaseField.includes('%1$s'),
      `${locale} decreaseField must keep %1$s placeholder`,
    );
    assert.ok(
      appearance.strings.increaseField.includes('%1$s'),
      `${locale} increaseField must keep %1$s placeholder`,
    );
    assert.ok(
      appearance.strings.serverMismatchWarning.includes('%1$s') &&
        appearance.strings.serverMismatchWarning.includes('%2$s'),
      `${locale} serverMismatchWarning must keep %1$s and %2$s placeholders`,
    );
    assert.ok(
      appearance.strings.startWithRuns.includes('%1$d'),
      `${locale} startWithRuns must keep %1$d placeholder`,
    );

    for (const reasonKey of overlayAppearance.OVERLAY_STOP_REASON_KEYS) {
      const value = appearance.strings.stopReasons[reasonKey];
      assert.equal(typeof value, 'string', `${locale} stopReasons.${reasonKey} must be string`);
      assert.ok(value.trim().length > 0, `${locale} stopReasons.${reasonKey} must not be empty`);
      assert.ok(
        !value.startsWith('overlay.'),
        `${locale} stopReasons.${reasonKey} leaked raw key`,
      );
    }

    for (const serverKey of EXPECTED_SERVERS) {
      const value = appearance.strings.servers[serverKey];
      assert.ok(value && !value.startsWith('settings.'), `${locale} server ${serverKey}`);
    }

    for (const modeKey of EXPECTED_MODES) {
      const value = appearance.strings.modes[modeKey];
      assert.ok(value && !value.startsWith('tasks.'), `${locale} mode ${modeKey}`);
    }

    for (const resourceKey of overlayAppearance.OVERLAY_REFILL_RESOURCE_KEYS) {
      const value = appearance.strings.refillShortLabels[resourceKey];
      assert.equal(
        typeof value,
        'string',
        `${locale} refillShortLabels.${resourceKey} must be string`,
      );
      assert.ok(
        value.trim().length > 0 && !value.startsWith('overlay.'),
        `${locale} refillShortLabels.${resourceKey} invalid: ${value}`,
      );
    }

    for (const phaseKey of overlayAppearance.OVERLAY_ACTIVE_PHASE_KEYS) {
      const value = appearance.strings.activePhases[phaseKey];
      assert.equal(
        typeof value,
        'string',
        `${locale} activePhases.${phaseKey} must be string`,
      );
      assert.ok(
        value.trim().length > 0 && !value.startsWith('overlay.'),
        `${locale} activePhases.${phaseKey} invalid: ${value}`,
      );
    }

    if (locale === 'zh-CN') {
      assert.deepEqual(appearance.strings.refillShortLabels, {
        none: '不吃',
        Copper: '赤铜',
        Bronze: '青铜',
        Silver: '银果',
        Gold: '金果',
        SQ: '圣晶石',
      });
      assert.deepEqual(appearance.strings.activePhases, {
        battle: '战斗中',
        support: '选助战',
        navigation: '定位关卡',
        ap_regen: '等待回体',
        attention: '待处理',
        next_run_ready: '准备下一局',
      });
      assert.equal(appearance.strings.moreConditions, '更多条件');
      assert.equal(appearance.strings.otherToolsEntry, '其他工具（抽池/领礼物等）');
      assert.equal(appearance.strings.serverMismatchConfirm, '确认跨区服启动');
      assert.equal(appearance.strings.sqConfirmAction, '确认消耗圣晶石');
      assert.equal(appearance.strings.noSavedPresets, '暂无预设任务');
      assert.equal(appearance.strings.preparing, '准备中…');
      assert.equal(appearance.strings.serverChangedError, '前台区服已切换，请重开悬浮窗');
      assert.equal(appearance.strings.unsupportedMode, '暂不支持该页');
      assert.equal(appearance.strings.capsuleResume, '继续');
      assert.equal(appearance.strings.capsuleStopAfterRun, '局后停');
      assert.equal(appearance.strings.capsuleStop, '停止');
      assert.equal(appearance.strings.capsuleOpenApp, '主界面');
      // O-P2-3: unified player colloquialisms, PC remote pill wording, and dragControls sync
      assert.equal(appearance.strings.modes.CEBomb, '礼装搓丸子');
      assert.equal(appearance.strings.modes.Lottery, '无限池');
      assert.equal(appearance.strings.refillsLabel, '吃果');
      assert.equal(appearance.strings.ceDropsLabel, '掉礼装');
      assert.equal(appearance.strings.remoteConnected, 'PC 远程连接中');
      assert.equal(appearance.strings.remoteRoleTuner, '可调参');
      assert.equal(appearance.strings.dragControls, '拖动运行控制');
      assert.equal(appearance.strings.noSearchResults, '没有匹配的配置');
    }

    if (locale === 'zh-TW') {
      assert.equal(appearance.strings.modes.CEBomb, '禮裝搓丸子');
      assert.equal(appearance.strings.modes.Lottery, '無限池');
      assert.equal(appearance.strings.refillsLabel, '吃果');
      assert.equal(appearance.strings.ceDropsLabel, '掉禮裝');
      assert.equal(appearance.strings.remoteConnected, 'PC 遠端連線中');
      assert.equal(appearance.strings.remoteRoleTuner, '可調參');
      assert.equal(appearance.strings.dragControls, '拖曳執行控制');
    }

    seenModeTitles.add(appearance.strings.modeTitle);

    const payload = JSON.stringify(appearance);
    const bytes = new TextEncoder().encode(payload).length;
    assert.ok(bytes < 32_768, `${locale} appearance payload too large: ${bytes} bytes`);
  }

  // All 5 locales provide distinct localized titles (not falling back to one language).
  assert.equal(seenModeTitles.size, 5);
});
