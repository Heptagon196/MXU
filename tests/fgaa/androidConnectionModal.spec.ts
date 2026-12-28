import { test, expect } from '@playwright/test';
import path from 'node:path';
import { createFgaInterface } from '../../src/fgaa/taskInterface';

const ARTIFACT_DIR =
  'C:/Users/hepta/.gemini/antigravity/brain/e2f2d78e-f929-4e85-bef2-a2f65a3aec63';

type MockState = {
  shizuku: {
    available: boolean;
    supported: boolean;
    granted: boolean;
    requesting: boolean;
    canRequest: boolean;
    uid: number;
    outcome: string;
    installed?: boolean;
  };
  overlay: {
    granted: boolean;
    hostType: string;
    showing: boolean;
    shizukuFallback: boolean;
  };
  localShizuku: {
    active: boolean;
    starting: boolean;
    draining: boolean;
    awaitingFreshFrame?: boolean;
    session: number;
    display_id: number;
    width: number;
    height: number;
    rotation: number;
    captureTier: string;
    overlayHostType: string;
    overlayGranted: boolean;
    overlayShowing: boolean;
    foregroundAppGuardState: string;
    foregroundAppGuardEnabled: boolean;
    screenInteractive: boolean;
    error: string;
    delayStartMs: number;
    failStart: boolean;
  };
  accessibility: {
    enabled: boolean;
    pending: boolean;
    fault: string;
  };
  capture: {
    active: boolean;
    requesting: boolean;
    session: number;
    width: number;
    height: number;
    autoApproveAfterPolls: number;
  };
  virtual: {
    active: boolean;
    draining: boolean;
    session: number;
    display_id: number;
    width: number;
    height: number;
    focusMode: string;
    error: string;
    failLaunch: boolean;
    games: { packageName: string; label: string; server: string }[];
  };
  maa: {
    connected: boolean;
    failConnect: boolean;
    runningInstanceId?: string;
  };
};

async function dismissBootScreen(page: import('@playwright/test').Page) {
  const tasksTab = page.getByRole('tab', { name: '任务', exact: true });
  for (let i = 0; i < 30; i++) {
    if (await tasksTab.isVisible().catch(() => false)) return;
    const legacySkip = page.locator('#fgaa-chaldea-startup-skip');
    if (await legacySkip.isVisible().catch(() => false)) {
      await legacySkip.click().catch(() => {});
    }
    const skipButtons = page.getByRole('button', { name: '跳过此项', exact: true });
    const count = await skipButtons.count().catch(() => 0);
    for (let idx = 0; idx < count; idx++) {
      const btn = skipButtons.nth(idx);
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
      }
    }
    const enterBtn = page.getByRole('button', { name: /进入应用|跳过/ });
    if (await enterBtn.first().isVisible().catch(() => false)) {
      await enterBtn.first().click().catch(() => {});
    }
    await page.waitForTimeout(200);
  }
}

async function mountAndroidMock(
  page: import('@playwright/test').Page,
  initial?: Partial<MockState> & { initialLocalBackend?: 'shizuku' | 'accessibility' },
) {
  page.on('pageerror', (err) => {
    console.error('[PAGEERROR]', err);
  });

  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: createFgaInterface() }));
  await page.route(/\/api\/config(\/|$)/, (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/maa/initialized', (route) => route.fulfill({ status: 503 }));

  const wsClients: import('@playwright/test').WebSocketRoute[] = [];
  await page.routeWebSocket('**/api/ws', (ws) => {
    wsClients.push(ws);
    ws.onClose(() => {
      const idx = wsClients.indexOf(ws);
      if (idx >= 0) wsClients.splice(idx, 1);
    });
  });

  await page.exposeFunction('__emitWsMaaCallback', (message: string, details: string) => {
    const frame = JSON.stringify({
      type: 'maa-callback',
      payload: { message, details },
    });
    for (const client of wsClients) {
      try {
        client.send(frame);
      } catch {
        /* ignore closed */
      }
    }
  });

  const runningId = initial?.maa?.runningInstanceId;
  if (runningId) {
    await page.route('**/api/maa/state', (route) =>
      route.fulfill({
        json: {
          instances: {
            [runningId]: {
              connected: true,
              resource_loaded: true,
              tasker_inited: true,
              is_running: true,
              task_run_state: {
                statuses: { 't-1': 'pending' },
                mappings: { '8': 't-1' },
                pending_task_ids: [8],
                current_task_index: 0,
                overall_status: 'Running',
              },
            },
          },
          cached_adb_devices: [],
          cached_win32_windows: [],
          cached_wlroots_sockets: [],
          cached_gamescope_instances: [],
        },
      }),
    );
  }

  await page.addInitScript((initialBackend) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.removeItem('fgaa-android-screen');
    if (initialBackend) {
      localStorage.setItem('fgaa-android-local-backend', initialBackend);
    } else {
      localStorage.removeItem('fgaa-android-local-backend');
    }
    localStorage.removeItem('fgaa-android-display-mode');
    localStorage.removeItem('fgaa-android-virtual-compat-focus');
    localStorage.removeItem('fgaa-android-local-fg-guard');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  }, initial?.initialLocalBackend ?? null);

  await page.goto('/');
  await dismissBootScreen(page);
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await expect(page.locator('#fgaa-connection-capsule')).toBeVisible();

  await page.evaluate((init) => {
    const state = {
      shizuku: {
        available: true,
        supported: true,
        granted: true,
        requesting: false,
        canRequest: false,
        uid: 2000,
        outcome: 'granted',
        ...(init?.shizuku ?? {}),
      },
      overlay: {
        granted: false,
        hostType: 'NONE',
        showing: false,
        shizukuFallback: false,
        ...(init?.overlay ?? {}),
      },
      localShizuku: {
        active: false,
        starting: false,
        draining: false,
        session: -1,
        display_id: 0,
        width: 0,
        height: 0,
        rotation: 0,
        captureTier: 'NONE',
        overlayHostType: 'NONE',
        overlayGranted: false,
        overlayShowing: false,
        foregroundAppGuardState: 'DISABLED',
        foregroundAppGuardEnabled: true,
        screenInteractive: true,
        error: '',
        delayStartMs: 0,
        failStart: false,
        ...(init?.localShizuku ?? {}),
      },
      accessibility: {
        enabled: false,
        pending: false,
        fault: '',
        ...(init?.accessibility ?? {}),
      },
      capture: {
        active: false,
        requesting: false,
        session: -1,
        width: 0,
        height: 0,
        autoApproveAfterPolls: 2,
        ...(init?.capture ?? {}),
      },
      virtual: {
        active: false,
        draining: false,
        session: -1,
        display_id: -1,
        width: 0,
        height: 0,
        focusMode: 'COMPATIBLE',
        error: '',
        failLaunch: false,
        games: [{ packageName: 'com.bilibili.fatego', label: 'Fate/GO', server: 'Cn' }],
        ...(init?.virtual ?? {}),
      },
      maa: {
        connected: false,
        failConnect: false,
        ...(init?.maa ?? {}),
      },
    };

    const calls: { command: string; args: unknown }[] = [];
    let capturePollsSinceStart = 0;
    let nextCtrlId = 100;
    const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

    function emitEvent(eventName: string, payload: unknown) {
      const set = listeners.get(eventName);
      if (set) {
        for (const fn of set) {
          fn({ payload });
        }
      }
      if (eventName === 'maa-callback') {
        const p = payload as { message: string; details: string };
        const wsEmit = (window as unknown as { __emitWsMaaCallback?: (m: string, d: string) => void })
          .__emitWsMaaCallback;
        wsEmit?.(p.message, p.details);
      }
    }

    Object.defineProperty(window, '__TAURI__', { value: {}, configurable: true });
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', {
      value: {
        unregisterListener: () => {},
      },
      configurable: true,
    });
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        transformCallback: (fn: (event: { payload: unknown }) => void) => {
          const id = Math.floor(Math.random() * 1e9);
          (window as unknown as Record<string, unknown>)[`__cb_${id}`] = fn;
          return id;
        },
        invoke: async (command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          if (command === 'plugin:event|listen') {
            const eventName = String(args?.event ?? '');
            const handlerId = args?.handler as number;
            const fn = (window as unknown as Record<string, (e: { payload: unknown }) => void>)[
              `__cb_${handlerId}`
            ];
            if (fn) {
              if (!listeners.has(eventName)) listeners.set(eventName, new Set());
              listeners.get(eventName)!.add(fn);
            }
            return handlerId;
          }
          if (command === 'plugin:event|unlisten') return;
          if (command === 'maa_get_version') return '5.10.0';
          if (command === 'maa_check_version') {
            return { is_compatible: true, current: '5.10.0', minimum: '5.0.0' };
          }
          if (command === 'maa_init') return true;
          if (command === 'maa_create_instance') return true;
          if (command === 'maa_get_all_states') {
            const instances: Record<string, unknown> = {};
            if (state.maa.runningInstanceId) {
              instances[state.maa.runningInstanceId] = {
                connected: state.maa.connected,
                resource_loaded: true,
                tasker_inited: true,
                is_running: true,
              };
            }
            return {
              instances,
              cached_adb_devices: [],
              cached_win32_windows: [],
              cached_wlroots_sockets: [],
              cached_gamescope_instances: [],
            };
          }
          if (command === 'maa_get_connection_status') {
            return state.maa.connected ? 'Connected' : 'Disconnected';
          }
          if (command === 'maa_connect_controller') {
            const ctrlId = ++nextCtrlId;
            if (state.maa.failConnect) {
              setTimeout(() => {
                emitEvent('maa-callback', {
                  message: 'Controller.Action.Failed',
                  details: JSON.stringify({ ctrl_id: ctrlId }),
                });
              }, 20);
              return ctrlId;
            }
            state.maa.connected = true;
            setTimeout(() => {
              emitEvent('maa-callback', {
                message: 'Controller.Action.Succeeded',
                details: JSON.stringify({ ctrl_id: ctrlId }),
              });
            }, 20);
            return ctrlId;
          }

          if (command === 'fgaa_android_shizuku_status') return { ...state.shizuku };
          if (command === 'fgaa_android_open_shizuku_app') {
            const installed = state.shizuku.installed !== false;
            return { opened: installed, installed };
          }
          if (command === 'fgaa_android_shizuku_request') {
            state.shizuku.granted = true;
            state.shizuku.canRequest = false;
            state.shizuku.outcome = 'granted';
            return { ...state.shizuku };
          }
          if (command === 'fgaa_android_overlay_permission_status') {
            return {
              granted: state.overlay.granted,
              hostType: state.overlay.hostType,
              showing: state.overlay.showing,
            };
          }
          if (command === 'fgaa_android_open_overlay_settings') {
            return { opened: true, granted: state.overlay.granted };
          }
          if (command === 'fgaa_android_grant_overlay_via_shizuku') {
            if (state.overlay.shizukuFallback) {
              return {
                granted: false,
                fallbackRequired: true,
                error: 'OVERLAY_FALLBACK_REQUIRED',
              };
            }
            state.overlay.granted = true;
            state.overlay.hostType = 'APPLICATION_OVERLAY';
            state.localShizuku.overlayGranted = true;
            return { granted: true, fallbackRequired: false, error: '' };
          }
          if (command === 'fgaa_android_local_shizuku_status') {
            return {
              ...state.localShizuku,
              overlayGranted: state.overlay.granted || state.localShizuku.overlayGranted,
            };
          }
          if (command === 'fgaa_android_local_shizuku_start') {
            if (state.localShizuku.delayStartMs > 0) {
              await new Promise((r) => setTimeout(r, state.localShizuku.delayStartMs));
            }
            if (state.localShizuku.failStart) {
              state.localShizuku.error = 'Shizuku binder dead';
              return { ...state.localShizuku };
            }
            state.localShizuku.active = true;
            state.localShizuku.starting = false;
            state.localShizuku.session = 17;
            state.localShizuku.display_id = 0;
            state.localShizuku.width = 1920;
            state.localShizuku.height = 1080;
            state.localShizuku.rotation = 1;
            state.localShizuku.captureTier = 'MIRROR_SURFACE';
            state.localShizuku.overlayHostType = 'APPLICATION_OVERLAY';
            state.localShizuku.overlayGranted = state.overlay.granted;
            state.localShizuku.overlayShowing = state.overlay.granted;
            state.localShizuku.foregroundAppGuardState =
              args?.foregroundAppGuardEnabled === false ? 'DISABLED' : 'MATCHED';
            state.localShizuku.error = '';
            return { ...state.localShizuku };
          }
          if (command === 'fgaa_android_local_shizuku_stop') {
            state.localShizuku.active = false;
            state.localShizuku.session = -1;
            state.localShizuku.width = 0;
            state.localShizuku.height = 0;
            state.localShizuku.captureTier = 'NONE';
            state.localShizuku.overlayShowing = false;
            state.maa.connected = false;
            return { ...state.localShizuku };
          }
          if (command === 'fgaa_android_input_status') return { ...state.accessibility };
          if (command === 'fgaa_android_input_settings') return {};
          if (command === 'fgaa_android_capture_status') {
            if (state.capture.requesting) {
              capturePollsSinceStart++;
              if (capturePollsSinceStart >= state.capture.autoApproveAfterPolls) {
                state.capture.requesting = false;
                state.capture.active = true;
                state.capture.session = 23;
                state.capture.width = 1920;
                state.capture.height = 1080;
              }
            }
            return {
              active: state.capture.active,
              requesting: state.capture.requesting,
              session: state.capture.session,
              width: state.capture.width,
              height: state.capture.height,
            };
          }
          if (command === 'fgaa_android_capture_start') {
            capturePollsSinceStart = 0;
            state.capture.requesting = true;
            return {};
          }
          if (command === 'fgaa_android_capture_stop') {
            state.capture.active = false;
            state.capture.requesting = false;
            state.capture.session = -1;
            state.capture.width = 0;
            state.capture.height = 0;
            state.maa.connected = false;
            return {};
          }
          if (command === 'fgaa_android_virtual_capture_status') {
            return {
              active: state.virtual.active,
              requesting: false,
              draining: state.virtual.draining,
              session: state.virtual.session,
              display_id: state.virtual.display_id,
              width: state.virtual.width,
              height: state.virtual.height,
              focusMode: state.virtual.focusMode,
              error: state.virtual.error,
            };
          }
          if (command === 'fgaa_android_virtual_games') {
            return { games: state.virtual.games };
          }
          if (command === 'fgaa_android_virtual_connect') return { connection: 'connected' };
          if (command === 'fgaa_android_virtual_create') {
            return {
              connection: 'connected',
              display: { displayId: 31, generation: 5, frames: 0, focusMode: state.virtual.focusMode },
            };
          }
          if (command === 'fgaa_android_virtual_launch_game') {
            if (state.virtual.failLaunch) throw new Error('Launch rejected');
            return {};
          }
          if (command === 'fgaa_android_virtual_status') {
            return {
              connection: 'connected',
              display: { displayId: 31, generation: 5, frames: 3, focusMode: state.virtual.focusMode },
            };
          }
          if (command === 'fgaa_android_virtual_capture_start') {
            state.virtual.active = true;
            state.virtual.session = 44;
            state.virtual.display_id = 31;
            state.virtual.width = 1920;
            state.virtual.height = 1080;
            state.virtual.error = '';
            return {};
          }
          if (command === 'fgaa_android_virtual_disconnect') {
            state.virtual.active = false;
            state.virtual.session = -1;
            state.virtual.display_id = -1;
            state.virtual.width = 0;
            state.virtual.height = 0;
            state.maa.connected = false;
            return {};
          }
          if (command === 'fgaa_android_set_overlay_server') return {};
          if (command === 'fgaa_android_system_theme') return {};
          if (command === 'fgaa_android_screensaver_status') return { active: false, canActivate: false };
          if (command === 'fgaa_android_webview_reclaim_status') {
            return {
              enabled: true,
              blocked: false,
              reason: '',
              reclaimed: false,
              mode: 'none',
              reclaimCount: 0,
              restoredFromReclaim: false,
              delayMs: 60000,
            };
          }
          if (command === 'fgaa_android_set_webview_reclaim_enabled') {
            return {
              enabled: Boolean(args?.enabled),
              blocked: false,
              reason: '',
              reclaimed: false,
              mode: 'none',
              reclaimCount: 0,
              restoredFromReclaim: false,
              delayMs: 60000,
            };
          }
          if (command === 'fgaa_android_set_webview_reclaim_blocked') {
            return {
              enabled: true,
              blocked: Boolean(args?.blocked),
              reason: String(args?.reason ?? ''),
              reclaimed: false,
              mode: 'none',
              reclaimCount: 0,
              restoredFromReclaim: false,
              delayMs: 60000,
            };
          }
          return {};
        },
      },
    });

    (window as unknown as Record<string, unknown>).__androidMock = {
      state,
      calls,
    };
    window.dispatchEvent(new Event('focus'));
  }, initial ?? {});

  // Wait one tick for focus refresh to hydrate mocked state
  await page.waitForTimeout(150);
}

test('capsule modal, Escape focus restore, Shizuku & overlay flows, Local Shizuku pipeline, connected state & task lock, and 390x844 / 844x390 CTA bounds', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountAndroidMock(page, {
    shizuku: {
      available: true,
      supported: true,
      granted: false,
      requesting: false,
      canRequest: true,
      uid: 2000,
      outcome: 'required',
    },
    overlay: {
      granted: false,
      hostType: 'NONE',
      showing: false,
      shizukuFallback: true,
    },
    localShizuku: {
      active: false,
      starting: false,
      draining: false,
      session: -1,
      display_id: 0,
      width: 0,
      height: 0,
      rotation: 0,
      captureTier: 'NONE',
      overlayHostType: 'NONE',
      overlayGranted: false,
      overlayShowing: false,
      foregroundAppGuardState: 'DISABLED',
      foregroundAppGuardEnabled: true,
      screenInteractive: true,
      error: '',
      delayStartMs: 250,
      failStart: false,
    },
  });

  // Inline mobile dropdown toggle must be gone; screenshot button is in topbar right, and a single 2-row control card sits below instance tabs.
  await expect(page.locator('#fgaa-mobile-connection-toggle')).toHaveCount(0);
  const topbar = page.locator('.fgaa-mobile-topbar');
  const screenshotBtn = topbar.locator('#fgaa-mobile-screenshot-button');
  await expect(screenshotBtn).toBeVisible();
  await expect(screenshotBtn).toBeEnabled();
  await expect(page.locator('#fgaa-mobile-screenshot-button')).toHaveCount(1);

  const controlCard = page.getByTestId('android-control-card');
  await expect(controlCard).toBeVisible();
  const serverBar = controlCard.getByTestId('android-server-bar');
  await expect(serverBar).toBeVisible();
  await expect(serverBar.getByTestId('android-region-select')).toHaveCount(0);
  await expect(serverBar.locator('button')).toHaveCount(0); // refresh button removed from card row
  const serverSelect = serverBar.getByTestId('android-server-select');
  await expect(serverSelect).toBeVisible();
  await expect(serverBar.locator('select')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  // Switching server via the single unified selector syncs persisted server/package state.
  await serverSelect.selectOption({ value: 'Jp' });
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('fgaa-android-server-v1') || '{}')),
    )
    .toMatchObject({ server: 'Jp', packageName: 'com.aniplex.fategrandorder' });
  await serverSelect.selectOption({ value: 'Cn' });
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem('fgaa-android-server-v1') || '{}')),
    )
    .toMatchObject({ server: 'Cn', packageName: 'com.bilibili.fatego' });

  const barModeLocal = controlCard.getByTestId('bar-mode-local');
  const barModeVirtual = controlCard.getByTestId('bar-mode-virtual');
  const capsule = controlCard.locator('#fgaa-connection-capsule');
  await expect(capsule).toBeVisible();

  // Verify unified 2-row card geometry:
  // Topbar right screenshot button sits inside topbar; Row 1 has mode switcher + status trigger on same line; Row 2 has server bar below Row 1.
  const shotBox = await screenshotBtn.boundingBox();
  const switcherBox = await controlCard.getByTestId('android-mode-switcher').boundingBox();
  const capsuleBox = await capsule.boundingBox();
  const barBox = await serverBar.boundingBox();
  expect(shotBox).not.toBeNull();
  expect(switcherBox).not.toBeNull();
  expect(capsuleBox).not.toBeNull();
  expect(barBox).not.toBeNull();
  expect(shotBox!.y + shotBox!.height).toBeLessThanOrEqual(56);
  expect(Math.abs(switcherBox!.y - capsuleBox!.y)).toBeLessThanOrEqual(4);
  expect(barBox!.y).toBeGreaterThan(switcherBox!.y + switcherBox!.height - 2);
  expect(capsuleBox!.x + capsuleBox!.width).toBeLessThanOrEqual(390);
  expect(barBox!.height).toBeLessThanOrEqual(52);

  await expect(barModeLocal).toHaveAttribute('aria-pressed', 'true');
  await expect(barModeVirtual).toHaveAttribute('aria-pressed', 'false');
  await expect(capsule).toHaveAttribute('aria-label', /当前屏幕/);
  await expect(capsule).toHaveAttribute('aria-label', /配置与连接/);
  await expect(capsule).toContainText('未连接');

  // Direct inline switching between local and virtual screen modes on the task page.
  await barModeVirtual.click();
  await expect(barModeVirtual).toHaveAttribute('aria-pressed', 'true');
  await expect(capsule).toHaveAttribute('aria-label', /虚拟屏幕/);
  await barModeLocal.click();
  await expect(barModeLocal).toHaveAttribute('aria-pressed', 'true');
  await expect(capsule).toHaveAttribute('aria-label', /当前屏幕/);

  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'android-connection-capsule-portrait-390x844.png'),
  });

  // 1. Click capsule -> opens modal; Escape closes modal and restores focus to capsule.
  await capsule.click();
  const modal = page.locator('#fgaa-connection-modal');
  await expect(modal).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(capsule).toBeFocused();

  // 2. Re-open modal -> smart default is Current Screen · Shizuku without redundant recommended badge.
  await capsule.click();
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('modal-mode-local')).toHaveAttribute('aria-checked', 'true');
  await expect(modal.getByTestId('modal-mode-local')).not.toContainText('推荐 · 免录屏弹窗');
  const primaryCta = modal.getByTestId('modal-primary-cta');
  await expect(primaryCta).toHaveText('开启悬浮按钮并连接');
  await expect(primaryCta).toBeDisabled(); // Shizuku not yet granted

  // Assert fixed footer primary CTA is strictly inside 390x844 portrait viewport!
  const portraitBox = await primaryCta.boundingBox();
  expect(portraitBox).not.toBeNull();
  expect(portraitBox!.y).toBeGreaterThanOrEqual(0);
  expect(portraitBox!.y + portraitBox!.height).toBeLessThanOrEqual(844);
  expect(portraitBox!.x).toBeGreaterThanOrEqual(0);
  expect(portraitBox!.x + portraitBox!.width).toBeLessThanOrEqual(390);

  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'android-connection-modal-local-shizuku-390x844.png'),
  });

  // 3. Grant Shizuku inline -> turns green, unlocks primary CTA, and silently attempts overlay auto-grant!
  await modal.getByTestId('checklist-shizuku-grant').click();
  await expect(modal.getByTestId('checklist-shizuku')).toContainText('已就绪');
  await expect(primaryCta).toBeEnabled();

  // 4. Auto overlay grant via Shizuku is blocked by ROM (fallbackRequired=true) ->
  // silently falls back to manual settings entry without polluting error alert or looping retries!
  await expect(modal.getByTestId('checklist-overlay-settings')).toBeVisible();
  await expect(modal.getByTestId('modal-error-alert')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.filter(
            (c) => c.command === 'fgaa_android_grant_overlay_via_shizuku',
          ).length,
      ),
    )
    .toBe(1);
  await modal.getByTestId('checklist-overlay-settings').click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.some(
            (c) => c.command === 'fgaa_android_open_overlay_settings',
          ),
      ),
    )
    .toBe(true);

  // Simulate user enabling overlay in Android Settings and returning to app (window.focus)
  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.overlay.granted = true;
    mock.state.overlay.hostType = 'APPLICATION_OVERLAY';
    window.dispatchEvent(new Event('focus'));
  });
  await expect(modal.getByTestId('checklist-overlay')).toContainText('已就绪');
  const grantAttemptsAfterFocus = await page.evaluate(
    () =>
      (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.filter(
        (c) => c.command === 'fgaa_android_grant_overlay_via_shizuku',
      ).length,
  );
  expect(grantAttemptsAfterFocus).toBe(1);

  // 5. One-click Local Shizuku connect -> blocks backdrop dismiss while busy, connects, auto-closes!
  await primaryCta.click();
  // Try clicking backdrop while busy -> modal MUST remain open!
  await page.locator('#fgaa-connection-modal-backdrop').click({ position: { x: 5, y: 5 }, force: true });
  await expect(modal).toBeVisible();
  // Auto-closes ~600ms after connect succeeds!
  await expect(modal).toHaveCount(0, { timeout: 4000 });
  await expect(capsule).toContainText('已连接');

  // 6. Re-open modal in connected state -> compact running card, mode switching disabled!
  await capsule.click();
  await expect(modal).toBeVisible();
  const runningCard = modal.getByTestId('connected-status-card');
  await expect(runningCard).toBeVisible();
  await expect(runningCard).toContainText('当前屏幕 · Shizuku');
  await expect(runningCard).toContainText('主屏镜像（低延迟）');
  await expect(runningCard).toContainText('1920 × 1080');
  await expect(runningCard).toContainText('独立悬浮窗（已显示）');
  await expect(modal.getByTestId('modal-mode-local')).toBeDisabled();
  await expect(modal.getByTestId('modal-mode-virtual')).toBeDisabled();
  await expect(modal.getByTestId('modal-primary-cta')).toHaveText('断开并关闭悬浮按钮');

  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'android-connection-modal-connected-390x844.png'),
  });

  // 7. Disconnect -> back to setup state
  await modal.getByTestId('modal-primary-cta').click();
  await expect(modal.getByTestId('connected-status-card')).toHaveCount(0);
  await expect(modal.getByTestId('modal-mode-virtual')).toBeEnabled();

  // 8. Switch to Virtual screen: resolution selector must be visible OUTSIDE Advanced Options
  // and default to 1280x720 (with NO 1600x720 preset), then check 844x390 landscape viewport bounds!
  await modal.getByTestId('modal-mode-virtual').click();
  await expect(modal.getByTestId('virtual-single-game')).toBeVisible();
  const resSelect = modal.getByTestId('virtual-resolution-select');
  await expect(resSelect).toBeVisible();
  await expect(resSelect).toHaveValue('1280x720');
  const resOptions = await resSelect.locator('option').evaluateAll((opts) =>
    opts.map((opt) => (opt as HTMLOptionElement).value),
  );
  expect(resOptions).toEqual(['1280x720', '1920x1080', 'auto']);
  await modal.getByTestId('modal-advanced-toggle').click();
  await expect(resSelect).toBeVisible();

  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(150);
  const landscapeBox = await modal.getByTestId('modal-primary-cta').boundingBox();
  expect(landscapeBox).not.toBeNull();
  expect(landscapeBox!.y).toBeGreaterThanOrEqual(0);
  expect(landscapeBox!.y + landscapeBox!.height).toBeLessThanOrEqual(390);
  expect(landscapeBox!.x).toBeGreaterThanOrEqual(0);
  expect(landscapeBox!.x + landscapeBox!.width).toBeLessThanOrEqual(844);

  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'android-connection-modal-virtual-advanced-844x390.png'),
  });
});

test('Local Accessibility auto-connect pipeline & Virtual Shizuku pipeline + failure cleanup + error banner', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountAndroidMock(page, {
    shizuku: {
      available: false,
      supported: false,
      granted: false,
      requesting: false,
      canRequest: false,
      uid: -1,
      outcome: 'unavailable',
    },
    accessibility: {
      enabled: false,
      pending: false,
      fault: '',
    },
  });

  // Smart default when Shizuku is unavailable -> Local Accessibility
  await page.locator('#fgaa-connection-capsule').click();
  const modal = page.locator('#fgaa-connection-modal');
  await expect(modal.getByTestId('checklist-accessibility')).toBeVisible();
  await expect(modal.getByTestId('modal-primary-cta')).toHaveText('前往开启无障碍');

  // Click CTA -> invokes fgaa_android_input_settings
  await modal.getByTestId('modal-primary-cta').click();
  const callsAfterOpen = await page.evaluate(
    () => (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls,
  );
  expect(callsAfterOpen.some((c) => c.command === 'fgaa_android_input_settings')).toBe(true);

  // User enables accessibility and returns via visibilitychange -> auto-refreshes & unlocks capture CTA!
  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.accessibility.enabled = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(modal.getByTestId('checklist-accessibility')).toContainText('已开启');
  await expect(modal.getByTestId('modal-primary-cta')).toHaveText('允许录屏并连接');

  // Click "允许录屏并连接" -> starts capture -> waits first frame -> auto-connects Maa -> auto-closes!
  await modal.getByTestId('modal-primary-cta').click();
  await expect(modal).toHaveCount(0, { timeout: 4000 });
  await expect(page.locator('#fgaa-connection-capsule')).toContainText('已连接');

  // Re-open, disconnect, switch to Virtual with Shizuku available + failLaunch -> verifies cleanup & error banner!
  await page.locator('#fgaa-connection-capsule').click();
  await modal.getByTestId('modal-primary-cta').click();
  await expect(modal.getByTestId('connected-status-card')).toHaveCount(0);

  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.shizuku.available = true;
    mock.state.shizuku.supported = true;
    mock.state.shizuku.granted = true;
    mock.state.virtual.failLaunch = true;
    mock.state.virtual.games = [
      { packageName: 'com.bilibili.fatego', label: 'Fate/GO', server: 'Cn' },
      { packageName: 'com.aniplex.fategrandorder', label: 'Fate/GO JP', server: 'Jp' },
    ];
    window.dispatchEvent(new Event('focus'));
  });

  await modal.getByTestId('modal-mode-virtual').click();
  await expect(modal.getByTestId('virtual-game-select')).toBeVisible();
  await modal.getByTestId('modal-primary-cta').click();
  await expect(modal.getByTestId('modal-error-alert')).toContainText('Launch rejected');

  // Verify virtual_disconnect cleanup was invoked on mid-way launch failure!
  const disconnectCount = await page.evaluate(
    () =>
      (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.filter(
        (c) => c.command === 'fgaa_android_virtual_disconnect',
      ).length,
  );
  expect(disconnectCount).toBeGreaterThanOrEqual(1);

  // Close modal -> compact error banner is visible below capsule and clicking it reopens modal!
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  const errorBanner = page.locator('#fgaa-connection-error-banner');
  await expect(errorBanner).toBeVisible();
  await errorBanner.click();
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('modal-error-alert')).toBeVisible();

  // Fix launch -> Virtual Shizuku one-click pipeline succeeds & connected card shows focus mode badge!
  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.virtual.failLaunch = false;
  });
  await modal.getByTestId('modal-primary-cta').click();
  await expect(modal).toHaveCount(0, { timeout: 4000 });
  await expect(page.getByTestId('bar-mode-virtual')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#fgaa-connection-capsule')).toHaveAttribute('aria-label', /虚拟屏幕/);
  await expect(page.locator('#fgaa-connection-capsule')).toContainText('已连接');

  await page.locator('#fgaa-connection-capsule').click();
  await expect(modal.getByTestId('connected-status-card')).toContainText('虚拟屏幕 · Shizuku');
  await expect(modal.getByTestId('connected-status-card')).toContainText('兼容模式（降级）');
  await expect(modal.getByTestId('modal-primary-cta')).toHaveText('断开独立屏幕');
});

test('connected state locks disconnect and mode switching while a task is running', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem(
      'mxu-config-FGAA',
      JSON.stringify({
        version: '1.0',
        instances: [
          {
            id: 'running-inst',
            name: '运行中测试',
            tasks: [
              {
                id: 't-1',
                taskName: 'FGAA.FP',
                enabled: true,
                expanded: false,
                optionValues: {},
              },
            ],
          },
        ],
        settings: { language: 'zh-CN' },
        lastActiveInstanceId: 'running-inst',
      }),
    );
  });

  await mountAndroidMock(page, {
    shizuku: {
      available: true,
      supported: true,
      granted: true,
      requesting: false,
      canRequest: false,
      uid: 2000,
      outcome: 'granted',
    },
    overlay: {
      granted: true,
      hostType: 'APPLICATION_OVERLAY',
      showing: true,
      shizukuFallback: false,
    },
    localShizuku: {
      active: true,
      starting: false,
      draining: false,
      session: 17,
      display_id: 0,
      width: 1920,
      height: 1080,
      rotation: 1,
      captureTier: 'MIRROR_SURFACE',
      overlayHostType: 'APPLICATION_OVERLAY',
      overlayGranted: true,
      overlayShowing: true,
      foregroundAppGuardState: 'MATCHED',
      foregroundAppGuardEnabled: true,
      screenInteractive: true,
      error: '',
      delayStartMs: 0,
      failStart: false,
    },
    maa: {
      connected: true,
      failConnect: false,
      runningInstanceId: 'running-inst',
    },
  });

  await page.locator('#fgaa-connection-capsule').click();
  const modal = page.locator('#fgaa-connection-modal');
  await expect(modal.getByTestId('connected-status-card')).toBeVisible();
  await expect(modal.getByTestId('modal-task-running-hint')).toBeVisible();
  await expect(modal.getByTestId('modal-task-running-hint')).toContainText('请先停止当前任务');
  await expect(modal.getByTestId('modal-primary-cta')).toBeDisabled();
  await expect(modal.getByTestId('modal-mode-local')).toBeDisabled();
  await expect(modal.getByTestId('modal-mode-virtual')).toBeDisabled();
  await expect(page.getByTestId('bar-mode-local')).toBeDisabled();
  await expect(page.getByTestId('bar-mode-virtual')).toBeDisabled();
});

test('silently auto-grants overlay permission via Shizuku when Shizuku is already granted', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountAndroidMock(page, {
    shizuku: {
      available: true,
      supported: true,
      granted: true,
      requesting: false,
      canRequest: false,
      uid: 2000,
      outcome: 'granted',
    },
    overlay: {
      granted: false,
      hostType: 'NONE',
      showing: false,
      shizukuFallback: false,
    },
  });

  // Without any click, fgaa_android_grant_overlay_via_shizuku is automatically called once.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.filter(
            (c) => c.command === 'fgaa_android_grant_overlay_via_shizuku',
          ).length,
      ),
    )
    .toBe(1);
  await expect(page.locator('#fgaa-connection-error-banner')).toHaveCount(0);

  // Opening modal shows overlay permission already ready without manual grant button.
  await page.locator('#fgaa-connection-capsule').click();
  const modal = page.locator('#fgaa-connection-modal');
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('checklist-shizuku')).toContainText('已就绪');
  await expect(modal.getByTestId('checklist-overlay')).toContainText('已就绪');
  await expect(modal.getByTestId('checklist-overlay-grant')).toHaveCount(0);
  await expect(modal.getByTestId('modal-primary-cta')).toBeEnabled();
});

test('falls back to accessibility when Shizuku is unavailable even with persisted shizuku preference', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountAndroidMock(page, {
    initialLocalBackend: 'shizuku',
    shizuku: {
      available: false,
      supported: false,
      granted: false,
      requesting: false,
      canRequest: false,
      uid: -1,
      outcome: 'unavailable',
    },
    accessibility: {
      enabled: false,
      pending: false,
      fault: '',
    },
  });

  // Opening modal without usable Shizuku must default to accessibility mode despite persisted 'shizuku'.
  await page.locator('#fgaa-connection-capsule').click();
  const modal = page.locator('#fgaa-connection-modal');
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('checklist-accessibility')).toBeVisible();

  // Manual session switch to Shizuku guidance works while modal stays open.
  await modal.getByTestId('switch-local-backend').click();
  await expect(modal.getByTestId('checklist-shizuku')).toBeVisible();

  // Closing and re-opening resets session override and defaults back to accessibility while Shizuku is absent.
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await page.locator('#fgaa-connection-capsule').click();
  await expect(modal.getByTestId('checklist-accessibility')).toBeVisible();
});

test('exposes secondary disconnect button when local backend is active but Maa is disconnected', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountAndroidMock(page, {
    shizuku: {
      available: true,
      supported: true,
      granted: true,
      requesting: false,
      canRequest: false,
      uid: 2000,
      outcome: 'granted',
    },
    overlay: {
      granted: true,
      hostType: 'APPLICATION_OVERLAY',
      showing: true,
      shizukuFallback: false,
    },
    localShizuku: {
      active: true,
      starting: false,
      draining: false,
      session: 17,
      display_id: 0,
      width: 1920,
      height: 1080,
      rotation: 1,
      captureTier: 'MIRROR_SURFACE',
      overlayHostType: 'APPLICATION_OVERLAY',
      overlayGranted: true,
      overlayShowing: true,
      foregroundAppGuardState: 'MATCHED',
      foregroundAppGuardEnabled: true,
      screenInteractive: true,
      error: '',
      delayStartMs: 0,
      failStart: false,
    },
    maa: {
      connected: false,
      failConnect: false,
    },
  });

  await page.locator('#fgaa-connection-capsule').click();
  const modal = page.locator('#fgaa-connection-modal');
  await expect(modal).toBeVisible();
  await expect(modal).not.toContainText('仅需一次');
  await expect(modal.getByTestId('modal-primary-cta')).toBeVisible();
  const secondaryDisconnect = modal.getByTestId('modal-disconnect-secondary');
  await expect(secondaryDisconnect).toBeVisible();
  await expect(secondaryDisconnect).toBeEnabled();
  await expect(secondaryDisconnect).toHaveText('断开并关闭悬浮按钮');

  // Clicking secondary disconnect immediately stops Local Shizuku without needing to reconnect Maa first.
  await secondaryDisconnect.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.some(
            (c) => c.command === 'fgaa_android_local_shizuku_stop',
          ),
      ),
    )
    .toBe(true);
  await expect(modal.getByTestId('modal-disconnect-secondary')).toHaveCount(0);
});

test('keeps Connected state and silently rebinds across Portrait <-> Landscape capture session rotation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountAndroidMock(page, {
    shizuku: {
      available: true,
      supported: true,
      granted: true,
      requesting: false,
      canRequest: false,
      uid: 2000,
      outcome: 'granted',
    },
    overlay: {
      granted: true,
      hostType: 'APPLICATION_OVERLAY',
      showing: false,
      shizukuFallback: false,
    },
  });

  const capsule = page.locator('#fgaa-connection-capsule');
  await capsule.click();
  const modal = page.locator('#fgaa-connection-modal');
  await modal.getByTestId('modal-primary-cta').click();
  await expect(modal).toHaveCount(0, { timeout: 4000 });
  await expect(capsule).toContainText('已连接');

  // Simulate switching FGAA (Portrait, session=17) -> FGO (Landscape, session=18) -> FGAA (Portrait, session=19):
  // First poll lands while fresh Portrait frame is still settling (`awaitingFreshFrame: true`) and Maa reports Disconnected.
  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.localShizuku.session = 19;
    mock.state.localShizuku.width = 1080;
    mock.state.localShizuku.height = 2400;
    mock.state.localShizuku.rotation = 0;
    mock.state.localShizuku.awaitingFreshFrame = true;
    mock.state.maa.connected = false;
    window.dispatchEvent(new Event('focus'));
  });

  // Must stay "已连接" (never flash "就绪") while rotation frame settles.
  await page.waitForTimeout(120);
  await expect(capsule).toContainText('已连接');
  await expect(capsule).not.toContainText('就绪');

  // Fresh Portrait frame arrives on session=19 -> frontend silently rebinds Maa to capture_session=19.
  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.localShizuku.awaitingFreshFrame = false;
  });

  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            __androidMock: { calls: { command: string; args?: Record<string, unknown> }[] };
          }
        ).__androidMock.calls.some(
          (c) =>
            c.command === 'maa_connect_controller' &&
            (c.args?.config as { capture_session?: number } | undefined)?.capture_session === 19,
        ),
      ),
    )
    .toBe(true);

  await expect(capsule).toContainText('已连接');
  await capsule.click();
  await expect(modal.getByTestId('connected-status-card')).toBeVisible();
  await expect(modal.getByTestId('connected-status-card')).toContainText('1080 × 2400');
  await expect(modal.getByTestId('modal-primary-cta')).toHaveText('断开并关闭悬浮按钮');
});

test('Shizuku unavailable & denied guidance: open Shizuku, refresh check, SHIZUKU_NOT_INSTALLED alert, and light/dark + 390x844/844x390 layout audit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mountAndroidMock(page, {
    shizuku: {
      available: false,
      supported: false,
      granted: false,
      requesting: false,
      canRequest: false,
      uid: -1,
      outcome: 'unavailable',
      installed: true,
    },
    accessibility: {
      enabled: false,
      pending: false,
      fault: '',
    },
  });

  const modal = page.locator('#fgaa-connection-modal');
  const openBtn = modal.getByTestId('checklist-shizuku-open');
  const checkBtn = modal.getByTestId('checklist-shizuku-check');
  const guide = modal.getByTestId('checklist-shizuku-guide');
  const primaryCta = modal.getByTestId('modal-primary-cta');

  const assertShizukuGuidanceLayout = async (
    expectedDark: boolean,
    viewport: { width: number; height: number },
  ) => {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(120);

    const themeCheck = await page.evaluate(() => {
      const root = document.documentElement;
      const guideEl = document.querySelector('[data-testid="checklist-shizuku-guide"]') as HTMLElement | null;
      const openEl = document.querySelector('[data-testid="checklist-shizuku-open"]') as HTMLElement | null;
      const checkEl = document.querySelector('[data-testid="checklist-shizuku-check"]') as HTMLElement | null;
      const modalEl = document.querySelector('#fgaa-connection-modal') as HTMLElement | null;
      const guideStyle = guideEl ? getComputedStyle(guideEl) : null;
      const openStyle = openEl ? getComputedStyle(openEl) : null;
      const checkStyle = checkEl ? getComputedStyle(checkEl) : null;
      return {
        isDark: root.classList.contains('dark'),
        docNoHorizontalOverflow: root.scrollWidth <= window.innerWidth,
        modalNoHorizontalOverflow: modalEl ? modalEl.scrollWidth <= modalEl.clientWidth + 1 : false,
        guideColor: guideStyle?.color ?? '',
        guideBg: guideStyle?.backgroundColor ?? '',
        openColor: openStyle?.color ?? '',
        openBg: openStyle?.backgroundColor ?? '',
        checkColor: checkStyle?.color ?? '',
        checkBg: checkStyle?.backgroundColor ?? '',
      };
    });

    expect(themeCheck.isDark).toBe(expectedDark);
    expect(themeCheck.docNoHorizontalOverflow).toBe(true);
    expect(themeCheck.modalNoHorizontalOverflow).toBe(true);
    expect(themeCheck.guideColor).not.toBe('');
    expect(themeCheck.guideColor).not.toBe(themeCheck.guideBg);
    expect(themeCheck.openColor).not.toBe(themeCheck.openBg);
    expect(themeCheck.checkColor).not.toBe(themeCheck.checkBg);

    // Primary CTA in fixed footer must stay strictly inside viewport bounds.
    const ctaBox = await primaryCta.boundingBox();
    expect(ctaBox).not.toBeNull();
    expect(ctaBox!.x).toBeGreaterThanOrEqual(0);
    expect(ctaBox!.y).toBeGreaterThanOrEqual(0);
    expect(ctaBox!.x + ctaBox!.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(ctaBox!.y + ctaBox!.height).toBeLessThanOrEqual(viewport.height + 1);

    // Scroll Shizuku guidance controls into view (needed on short 390px landscape screens)
    // and assert visibility, horizontal containment, non-overlap, and unobstructed hit-testing.
    await openBtn.scrollIntoViewIfNeeded();
    await expect(openBtn).toBeVisible();
    await expect(checkBtn).toBeVisible();
    await guide.scrollIntoViewIfNeeded();
    await expect(guide).toBeVisible();

    const modalBox = await modal.boundingBox();
    const openBox = await openBtn.boundingBox();
    const checkBox = await checkBtn.boundingBox();
    const guideBox = await guide.boundingBox();
    expect(modalBox).not.toBeNull();
    expect(openBox).not.toBeNull();
    expect(checkBox).not.toBeNull();
    expect(guideBox).not.toBeNull();

    for (const box of [openBox!, checkBox!, guideBox!]) {
      expect(box.width).toBeGreaterThan(0);
      expect(box.height).toBeGreaterThan(0);
      expect(box.x).toBeGreaterThanOrEqual(modalBox!.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(modalBox!.x + modalBox!.width + 1);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
    }

    // Open & Check buttons must not overlap each other.
    const buttonsOverlap =
      openBox!.x < checkBox!.x + checkBox!.width - 1 &&
      openBox!.x + openBox!.width > checkBox!.x + 1 &&
      openBox!.y < checkBox!.y + checkBox!.height - 1 &&
      openBox!.y + openBox!.height > checkBox!.y + 1;
    expect(buttonsOverlap).toBe(false);

    // Hit-test both buttons after scrolling them into view to ensure neither header nor footer obscures them.
    await openBtn.scrollIntoViewIfNeeded();
    const openHit = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="checklist-shizuku-open"]') as HTMLElement | null;
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit)));
    });
    expect(openHit).toBe(true);

    await checkBtn.scrollIntoViewIfNeeded();
    const checkHit = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="checklist-shizuku-check"]') as HTMLElement | null;
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit)));
    });
    expect(checkHit).toBe(true);
    return themeCheck;
  };

  // Switch to Shizuku checklist while Shizuku is unavailable -> guidance banner + Open/Check buttons visible.
  await page.locator('#fgaa-connection-capsule').click();
  await expect(modal).toBeVisible();
  await modal.getByTestId('switch-local-backend').click();
  await expect(guide).toContainText('无线调试');

  // Light mode audit on both Portrait (390x844) and Landscape (844x390).
  const lightTheme = await assertShizukuGuidanceLayout(false, { width: 390, height: 844 });
  await assertShizukuGuidanceLayout(false, { width: 844, height: 390 });
  await page.setViewportSize({ width: 390, height: 844 });

  // Clicking "打开 Shizuku" when installed invokes fgaa_android_open_shizuku_app without error alert.
  await openBtn.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.filter(
            (c) => c.command === 'fgaa_android_open_shizuku_app',
          ).length,
      ),
    )
    .toBe(1);
  await expect(modal.getByTestId('modal-error-alert')).toHaveCount(0);

  // Clicking "打开 Shizuku" when NOT installed surfaces localized shizukuNotInstalled alert
  // (must NOT be swallowed by generic shizukuUnavailable error).
  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.shizuku.installed = false;
  });
  await openBtn.click();
  const errorAlert = modal.getByTestId('modal-error-alert');
  await expect(errorAlert).toBeVisible();
  await expect(errorAlert).toContainText('未检测到 Shizuku 应用');

  // Clicking "检测状态" triggers fgaa_android_shizuku_status refresh and picks up denied state guidance.
  const statusCallsBefore = await page.evaluate(
    () =>
      (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.filter(
        (c) => c.command === 'fgaa_android_shizuku_status',
      ).length,
  );
  await page.evaluate(() => {
    const mock = (window as unknown as { __androidMock: { state: MockState } }).__androidMock;
    mock.state.shizuku.available = true;
    mock.state.shizuku.supported = true;
    mock.state.shizuku.granted = false;
    mock.state.shizuku.canRequest = false;
    mock.state.shizuku.outcome = 'denied';
  });
  await checkBtn.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __androidMock: { calls: { command: string }[] } }).__androidMock.calls.filter(
            (c) => c.command === 'fgaa_android_shizuku_status',
          ).length,
      ),
    )
    .toBeGreaterThan(statusCallsBefore);

  await expect(guide).toBeVisible();
  await expect(guide).toContainText('已授权应用');

  // Switch to real Dark Mode via Drawer -> Settings -> 外观 -> 深色, reopen modal, and verify
  // denied guidance across BOTH Portrait (390x844) and Landscape (844x390).
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();
  await page.locator('#settings-cat-appearance').click();
  await page.getByRole('button', { name: /深色/ }).first().click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
    .toBe(true);
  await page.locator('#fgaa-mobile-back-button').click();

  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await page.locator('#fgaa-connection-capsule').click();
  await expect(modal).toBeVisible();
  if ((await openBtn.count()) === 0) {
    await modal.getByTestId('switch-local-backend').click();
  }
  await expect(guide).toContainText('已授权应用');

  const darkTheme = await assertShizukuGuidanceLayout(true, { width: 390, height: 844 });
  expect(darkTheme.guideBg).not.toBe(lightTheme.guideBg);
  expect(darkTheme.guideColor).not.toBe(lightTheme.guideColor);
  await assertShizukuGuidanceLayout(true, { width: 844, height: 390 });
});
