import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

test('virtual setup uses the selected game, preserves source isolation and cleans failed launches', async ({
  page,
}) => {
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: createFgaInterface() }));
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await expect(page.locator('#fgaa-mobile-connection-toggle')).toBeVisible();
  await page.evaluate(() => {
    let active = false,
      display = false,
      failLaunch = false,
      captureError = '';
    const calls: { command: string; args: unknown }[] = [];
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string, args?: unknown) => {
          calls.push({ command, args });
          if (command === 'fgaa_android_input_status') return { enabled: false };
          if (command === 'fgaa_android_capture_status')
            return { active: false, requesting: false, session: -1, width: 0, height: 0 };
          if (command === 'fgaa_android_virtual_capture_status')
            return {
              active,
              requesting: false,
              draining: false,
              session: active ? 9 : -1,
              display_id: active ? 25 : -1,
              width: active ? 1920 : 0,
              height: active ? 1080 : 0,
              error: captureError,
            };
          if (command === 'maa_get_connection_status') return 'Disconnected';
          if (command === 'fgaa_android_shizuku_status')
            return {
              available: true,
              supported: true,
              granted: true,
              requesting: false,
              canRequest: false,
            };
          if (command === 'fgaa_android_virtual_games')
            return {
              games: [{ packageName: 'com.aniplex.fategrandorder', label: 'FGO', server: 'Jp' }],
            };
          if (command === 'fgaa_android_virtual_connect') return { connection: 'connected' };
          if (command === 'fgaa_android_virtual_create') display = true;
          if (command === 'fgaa_android_virtual_create' || command === 'fgaa_android_virtual_status')
            return {
              connection: 'connected',
              display: { displayId: display ? 25 : -1, generation: 3, frames: 2 },
            };
          if (command === 'fgaa_android_virtual_launch_game') {
            if (failLaunch) throw Error('Launch rejected');
            return {};
          }
          if (command === 'fgaa_android_virtual_capture_start') {
            active = true;
            captureError = '';
            return {};
          }
          if (command === 'fgaa_android_virtual_disconnect') {
            active = false;
            display = false;
            return {};
          }
          throw Error(`Unexpected command ${command}`);
        },
      },
    });
    Object.defineProperty(window, 'virtualProbe', {
      value: {
        calls,
        fail: () => {
          failLaunch = true;
        },
        exit: () => {
          active = false;
          display = false;
          captureError = 'Game exited from the independent display';
        },
      },
    });
  });

  await page.locator('#fgaa-mode-virtual').click();
  await page.locator('#fgaa-mobile-connection-toggle').click();

  const section = page.getByRole('region', { name: 'Android 本机', exact: true });
  await expect(section.getByRole('combobox', { name: '已安装的游戏', exact: true })).toHaveValue(
    'com.aniplex.fategrandorder',
  );
  await expect(section.getByRole('combobox', { name: '独立屏幕分辨率', exact: true })).toHaveValue(
    'auto',
  );
  const start = section.getByRole('button', { name: '在独立屏幕启动游戏', exact: true });
  const connect = section.getByRole('button', { name: '连接独立屏幕', exact: true });
  await expect(connect).toBeDisabled();
  await start.click();
  await expect(connect).toBeEnabled();
  await expect(start).toHaveCount(0);
  await expect(section.getByRole('combobox', { name: '已安装的游戏', exact: true })).toHaveCount(0);
  await expect(section.locator('#fgaa-mode-virtual')).toBeDisabled();
  const calls = await page.evaluate(() => Reflect.get(window, 'virtualProbe').calls);
  expect(calls).toContainEqual({
    command: 'fgaa_android_virtual_create',
    args: { width: 0, height: 0, density: 0 },
  });
  expect(calls).toContainEqual({
    command: 'fgaa_android_virtual_launch_game',
    args: { generation: 3, packageName: 'com.aniplex.fategrandorder' },
  });
  expect(
    calls.some((call: { command: string }) => call.command === 'fgaa_android_capture_start'),
  ).toBe(false);
  await page.evaluate(() => Reflect.get(window, 'virtualProbe').exit());
  await expect(section.getByRole('alert')).toHaveText('Game exited from the independent display');
  await expect(connect).toBeDisabled();
  await expect(start).toBeEnabled();
  await start.click();
  await expect(connect).toBeEnabled();
  await expect(section.getByRole('alert')).toHaveCount(0);
  await section.getByRole('button', { name: '停止捕获并断开', exact: true }).click();
  await expect(start).toBeEnabled();
  await section.getByRole('combobox', { name: '独立屏幕分辨率', exact: true }).selectOption('1920x1080');
  await page.evaluate(() => Reflect.get(window, 'virtualProbe').fail());
  await start.click();
  await expect(section.getByRole('alert')).toHaveText('Error: Launch rejected');
  await expect(connect).toBeDisabled();
  expect(await page.evaluate(() => Reflect.get(window, 'virtualProbe').calls)).toContainEqual({
    command: 'fgaa_android_virtual_create',
    args: { width: 1920, height: 1080, density: 0 },
  });
  expect(
    await page.evaluate(
      () =>
        Reflect.get(window, 'virtualProbe').calls.filter(
          (call: { command: string }) => call.command === 'fgaa_android_virtual_disconnect',
        ).length,
    ),
  ).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(section.locator('#fgaa-mode-virtual')).toHaveAttribute('aria-checked', 'true');
  await expect(section.getByRole('combobox', { name: '独立屏幕分辨率', exact: true })).toHaveValue(
    '1920x1080',
  );
  await page.screenshot({ path: 'test-results/android-virtual-setup-mobile.png', fullPage: true });
});
