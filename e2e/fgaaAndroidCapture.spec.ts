import { test, expect } from '@playwright/test';

test('capture settings follow consent, frames, revocation and retry without saving globals', async ({ page }) => {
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
    let status = { active: false, requesting: false, width: 0, height: 0, error: '' };
    let fail = false;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
      invoke: async (command: string) => {
        if (command === 'fgaa_android_input_status') return { enabled: false };
        if (command === 'fgaa_android_shizuku_status') return { available: false, supported: false, granted: false, requesting: false, canRequest: false, uid: -1, outcome: '' };
        if (command === 'fgaa_android_runtime_status' || command === 'fgaa_android_virtual_capture_status') return {};
        if (command === 'fgaa_android_capture_status') {
          if (fail) throw Error('Offline');
          return { ...status };
        }
        if (command === 'fgaa_android_capture_start') status.requesting = true;
        else if (command === 'fgaa_android_capture_stop') {
          status = { active: false, requesting: false, width: 0, height: 0, error: '' };
        } else return {};
        return { ...status };
      },
    } });
    Object.defineProperty(window, 'captureProbe', { value: (phase: string) => {
      fail = phase === 'fail';
      status = { active: phase === 'frame' || phase === 'waiting', requesting: false,
        width: phase === 'frame' ? 1920 : 0, height: phase === 'frame' ? 1080 : 0,
        error: phase === 'revoked' ? 'System stopped capture' : '' };
      window.dispatchEvent(new Event('focus'));
    } });
  });
  await page.getByRole('button', { name: /^Android 运行时与权限/ }).click();
  await expect(page.getByTestId('android-runtime-connection-summary')).toBeVisible();
  const diagnosticsToggle = page
    .getByTestId('android-runtime-diagnostics-card')
    .getByRole('button', { name: /连接排障与底层诊断/ });
  const section = page.getByRole('region', { name: '本机屏幕捕获', exact: true });
  await expect(diagnosticsToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(section).toHaveCount(0);
  await diagnosticsToggle.click();
  await expect(diagnosticsToggle).toHaveAttribute('aria-expanded', 'true');
  const state = section.getByRole('status');
  const start = section.getByRole('button', { name: '请求屏幕捕获', exact: true });
  await expect(state).toHaveText('未开始捕获');
  await start.click();
  await expect(state).toHaveText('等待系统授权');
  await expect(start).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'captureProbe')('waiting'));
  await expect(state).toHaveText('正在等待首帧画面…');
  await page.evaluate(() => Reflect.get(window, 'captureProbe')('frame'));
  await expect(state).toHaveText('正在捕获屏幕');
  await expect(section.getByText('主显示器：1920 × 1080', { exact: true })).toBeVisible();
  await section.getByRole('button', { name: '停止屏幕捕获', exact: true }).click();
  await expect(state).toHaveText('未开始捕获');
  await expect(section.getByText('主显示器：1920 × 1080', { exact: true })).toHaveCount(0);
  await start.click();
  await page.evaluate(() => Reflect.get(window, 'captureProbe')('revoked'));
  await expect(state).toHaveText('授权已取消或捕获已停止，可重新请求。');
  await expect(start).toBeEnabled();
  await page.evaluate(() => Reflect.get(window, 'captureProbe')('fail'));
  await expect(state).toHaveText('无法读取或更改捕获状态，请刷新重试。');
  await expect(start).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'captureProbe')('idle'));
  await section.getByRole('button', { name: '刷新捕获状态', exact: true }).click();
  await expect(state).toHaveText('未开始捕获');
  expect(await page.evaluate(() => localStorage.getItem('fgaa.global-settings.v1'))).toBeNull();
});
