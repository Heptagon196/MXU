import { test, expect } from '@playwright/test';

test('Desktop settings uses structured category rail with instant search', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();

  const root = page.locator('#fgaa-page-settings');
  const nav = root.getByRole('navigation', { name: '设置', exact: true });
  await expect(nav).toBeVisible();
  for (const label of ['FGA', 'AI 助手', 'Chaldea', '外观', '通用', '下载与更新', '网络与快捷工具', '关于']) {
    await expect(nav.getByRole('button', { name: label, exact: true })).toBeVisible();
  }

  await nav.getByRole('button', { name: 'FGA', exact: true }).click();
  await expect(root.getByText('战斗与停止条件')).toBeVisible();
  await expect(root.getByText('子分类与高级选项')).toBeVisible();

  await nav.getByRole('button', { name: 'Chaldea', exact: true }).click();
  await expect(root.getByText('原生图鉴数据缓存')).toBeVisible();
  await expect(root.getByRole('button', { name: '检查更新', exact: true })).toBeVisible();

  await root.locator('#fgaa-settings-search').fill('微调');
  await expect(nav.getByRole('button', { name: /微调/ }).first()).toBeVisible();
  await nav.getByRole('button', { name: /微调/ }).first().click();
  await expect(root.getByText('重置全部微调设置')).toBeVisible();

  await page.screenshot({ path: 'test-results/settings-layout-1360.png' });
});

test('Mobile settings uses hierarchical drill-down hub and search', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');
  // Dismiss startup Chaldea download overlay if shown during test
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();

  const root = page.locator('#fgaa-page-settings');
  await expect(root.locator('#settings-cat-fgaa-fga')).toBeVisible();
  await expect(root.locator('#settings-cat-fgaa-ai')).toBeVisible();
  await expect(root.locator('#settings-cat-fgaa-chaldea')).toBeVisible();

  // Search jump into fine-tune nested subpage: strictly ONE topbar with Back + Reset action
  await root.locator('#fgaa-settings-search').fill('微调');
  await root.getByRole('button', { name: /微调/ }).first().click();
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await expect(page.locator('#fgaa-mobile-back-button')).toBeVisible();
  await expect(page.locator('header.fgaa-mobile-topbar').getByRole('button', { name: '重置全部微调设置' })).toBeVisible();

  await page.screenshot({ path: 'test-results/settings-layout-390.png' });
});
