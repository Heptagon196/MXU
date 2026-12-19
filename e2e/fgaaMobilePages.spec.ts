import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

for (const viewport of [{ width: 390, height: 844 }, { width: 1000, height: 600 }]) {
  test(`Android separates Home and uses page drawers at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.route('**/api/interface', route => route.fulfill({ json: { interface: createFgaInterface(), translations: {}, basePath: '', dataPath: '/fixture' } }));
    await page.route('**/api/config', route => route.fulfill({ status: 404 }));
    await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
    await page.goto('/');
    await page.getByRole('button', { name: '跳过（DEV）', exact: true }).click();
    await page.evaluate(() => Object.defineProperty(window, '__FGAA_ANDROID__', { value: true }));
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    const menu = page.getByRole('button', { name: '打开导航菜单', exact: true });
    await menu.click();
    const drawer = page.getByRole('dialog', { name: '战斗配置', exact: true });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('button', { name: /导出全部/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).not.toBeVisible();
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    await expect(page.getByRole('navigation', { name: '设置', exact: true })).not.toBeVisible();
    await page.locator('#fgaa-page-settings header button, #fgaa-page-settings button[aria-label]').first().click();
    await page.getByRole('navigation', { name: '设置', exact: true }).getByRole('button', { name: 'FGA', exact: true }).click();
    await expect(page.getByRole('dialog')).not.toBeVisible();
    await page.getByRole('tab', { name: '首页', exact: true }).click();
    await expect(page.getByTestId('android-home')).toBeVisible();
    await expect(page.getByRole('button', { name: '开始任务', exact: true })).not.toBeVisible();
    await page.getByRole('tab', { name: '自动化', exact: true }).click();
    await expect(page.getByTestId('android-automation')).toBeVisible();
    await expect(page.locator('#logs-panel')).not.toBeVisible();
    await page.screenshot({ path: `test-results/android-pages-${viewport.width}.png` });
  });
}
