import { test, expect } from '@playwright/test';

test('Android input settings report permission state and refresh without saving unrelated drafts', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();
  await page.locator('#settings-cat-fgaa-fga').click();
  await page.evaluate(() => {
    let enabled = false;
    let fail = false;
    let heldContacts = 0;
    let fault = '';
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string) => {
          if (command === 'fgaa_android_input_status') {
            if (fail) throw new Error('Disconnected');
            return { enabled, displayId: 0, width: enabled ? 1920 : 0, height: enabled ? 1080 : 0, heldContacts, fault };
          }
          if (command === 'fgaa_android_input_settings') {
            enabled = true;
            return null;
          }
          if (command === 'fgaa_android_release_touches') {
            heldContacts = 0; fault = ''; return null;
          }
          if (command === 'fgaa_android_capture_status') return { active: false, requesting: false, width: 0, height: 0, error: '' };
          if (command === 'fgaa_android_shizuku_status') return { available: false, supported: false, granted: false, requesting: false, canRequest: false, uid: -1, outcome: '' };
          return {};
        },
      },
    });
    Object.defineProperty(window, 'failLocalInputProbe', {
      value: () => {
        fail = true;
      },
    });
    Object.defineProperty(window, 'holdLocalInputProbe', {
      value: () => { heldContacts = 1; fault = 'Timeout'; window.dispatchEvent(new Event('focus')); },
    });
  });
  await page.getByRole('button', { name: /^Android 运行时与权限/ }).click();
  await expect(page.getByTestId('android-runtime-connection-summary')).toBeVisible();
  const diagnosticsToggle = page
    .getByTestId('android-runtime-diagnostics-card')
    .getByRole('button', { name: /连接排障与底层诊断/ });
  const section = page.getByRole('region', { name: '本机输入服务', exact: true });
  await expect(diagnosticsToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(section).toHaveCount(0);
  await diagnosticsToggle.click();
  await expect(diagnosticsToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(section.getByRole('status')).toHaveText('服务未启用');
  await section.getByRole('button', { name: '打开系统无障碍设置', exact: true }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(section.getByRole('status')).toHaveText('服务已启用');
  await expect(section.getByText('主显示器：1920 × 1080', { exact: true })).toBeVisible();
  await page.evaluate(() => Reflect.get(window, 'holdLocalInputProbe')());
  await expect(section.getByRole('status')).toContainText('输入状态不确定');
  await section.getByRole('button', { name: '释放所有触点', exact: true }).click();
  await expect(section.getByRole('status')).toHaveText('服务已启用');
  await expect(section.getByRole('button', { name: '释放所有触点', exact: true })).toHaveCount(0);
  await page.evaluate(() => Reflect.get(window, 'failLocalInputProbe')());
  await section.getByRole('button', { name: '刷新服务状态', exact: true }).click();
  await expect(section.getByRole('status')).toHaveText('无法读取本机输入状态，请重试。');
  expect(await page.evaluate(() => localStorage.getItem('fgaa.global-settings.v1'))).toBeNull();
});
