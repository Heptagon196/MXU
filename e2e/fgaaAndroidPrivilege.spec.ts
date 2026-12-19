import { test, expect } from '@playwright/test';

test('Shizuku access is explicit and clears permission after service loss', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.evaluate(() => {
    let state = { available: false, supported: false, granted: false, requesting: false, canRequest: false, uid: -1, outcome: '' };
    let requests = 0;
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: { invoke: async (command: string) => {
      if (command === 'fgaa_android_shizuku_status') return { ...state };
      if (command === 'fgaa_android_shizuku_request') { requests++; state.requesting = true; return { ...state }; }
      throw new Error(`Unexpected command: ${command}`);
    } } });
    Object.defineProperty(window, 'shizukuProbe', { value: {
      set: (next: typeof state) => { state = next; window.dispatchEvent(new Event('focus')); },
      requests: () => requests,
    } });
  });
  await page.getByRole('button', { name: '高级', exact: true }).click();
  const section = page.getByRole('region', { name: '后台运行权限（Shizuku）', exact: true });
  const request = section.getByRole('button', { name: '请求 Shizuku 授权' });
  await expect(section.getByRole('status')).toContainText('服务未连接');
  await expect(request).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'shizukuProbe').set({ available: true, supported: true, granted: false, requesting: false, canRequest: true, uid: 2000, outcome: '' }));
  await expect(request).toBeEnabled();
  expect(await page.evaluate(() => Reflect.get(window, 'shizukuProbe').requests())).toBe(0);
  await request.click();
  await expect(section.getByRole('status')).toContainText('等待');
  await expect(request).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'shizukuProbe').set({ available: true, supported: true, granted: false, requesting: false, canRequest: true, uid: 2000, outcome: 'denied' }));
  await expect(section.getByRole('status')).toContainText('未获允许');
  await request.click();
  await page.evaluate(() => Reflect.get(window, 'shizukuProbe').set({ available: true, supported: true, granted: true, requesting: false, canRequest: false, uid: 2000, outcome: '' }));
  await expect(section.getByRole('status')).toContainText('已获得');
  await expect(request).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, 'shizukuProbe').set({ available: false, supported: false, granted: false, requesting: false, canRequest: false, uid: -1, outcome: '' }));
  await expect(section.getByRole('status')).toContainText('服务未连接');
  await expect(request).toBeDisabled();
  expect(await page.evaluate(() => Reflect.get(window, 'shizukuProbe').requests())).toBe(2);
});
