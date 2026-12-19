import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

test('native connection recovers status queries and handles cancelled consent', async ({ page }) => {
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: createFgaInterface() }));
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await expect(page.locator('#fgaa-mobile-connection-toggle')).toBeVisible();
  await page.evaluate(() => {
    let active = false,
      requesting = false,
      fail = false,
      pending = false,
      connected = false;
    Object.defineProperty(window, '__TAURI__', { value: {} });
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string) => {
          if (command === 'fgaa_android_virtual_capture_status')
            return {
              active: false,
              requesting: false,
              draining: false,
              session: -1,
              display_id: -1,
              width: 0,
              height: 0,
            };
          if (command === 'fgaa_android_input_status') return { enabled: true, pending };
          if (command === 'fgaa_android_capture_status') {
            if (fail) throw Error('Offline');
            return {
              active,
              requesting,
              session: active ? 3 : -1,
              width: active ? 1920 : 0,
              height: active ? 1080 : 0,
            };
          }
          if (command === 'fgaa_android_capture_start') {
            requesting = true;
            return;
          }
          if (command === 'fgaa_android_capture_stop') {
            active = false;
            requesting = false;
            return;
          }
          if (command === 'maa_get_connection_status')
            return connected ? 'Connected' : 'Disconnected';
          throw Error(`Unexpected command ${command}`);
        },
      },
    });
    Object.defineProperty(window, 'nativeConnectionProbe', {
      value: (phase: string) => {
        connected = phase === 'connected';
        fail = phase === 'fail';
        active = connected || phase === 'ready' || phase === 'busy';
        requesting = false;
        pending = phase === 'busy';
        window.dispatchEvent(new Event('focus'));
      },
    });
  });

  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();
  const toggle = page.locator('#fgaa-mobile-connection-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  const section = page.getByRole('region', { name: 'Android 本机', exact: true });
  const start = section.getByRole('button', { name: '授权屏幕捕获', exact: true });
  const connect = section.getByRole('button', { name: '连接本机', exact: true });
  await expect(start).toBeEnabled();
  await expect(connect).toBeDisabled();
  await start.click();
  await expect(section.getByRole('status')).toHaveText('等待系统屏幕捕获授权…');
  await expect(start).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'nativeConnectionProbe')('cancel'));
  await expect(start).toBeEnabled();
  await expect(connect).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'nativeConnectionProbe')('fail'));
  await expect(section.getByRole('alert')).toBeVisible();
  await expect(start).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'nativeConnectionProbe')('ready'));
  await expect(section.getByRole('alert')).toHaveCount(0);
  await expect(connect).toBeEnabled();
  await page.evaluate(() => Reflect.get(window, 'nativeConnectionProbe')('busy'));
  await expect(connect).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'nativeConnectionProbe')('ready'));
  await expect(connect).toBeEnabled();
  await expect(start).toHaveCount(0);
  await expect(section.getByRole('button', { name: '无障碍输入设置', exact: true })).toHaveCount(0);
  await page.evaluate(() => Reflect.get(window, 'nativeConnectionProbe')('connected'));
  await expect(connect).toHaveCount(0);
  await expect(section.locator('#fgaa-mode-local')).toBeDisabled();
  await expect(section.getByRole('button', { name: '停止捕获并断开', exact: true })).toBeEnabled();
  await section.getByRole('button', { name: '停止捕获并断开', exact: true }).click();
  await expect(start).toBeEnabled();
  await expect(connect).toBeDisabled();
});
