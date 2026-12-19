import { test, expect } from '@playwright/test';

for (const viewport of [
  { width: 390, height: 844 },
  { width: 844, height: 390 },
]) {
  test(`Android 4-tab bottom navigation & global sidebar at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      localStorage.setItem('mxu-language', 'zh-CN');
      Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
    });
    await page.goto('/');
    const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
    if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

    const nav = page.getByRole('tablist');
    await expect(nav).toHaveClass(/fgaa-product-navigation-bottom/);
    await expect(page.getByTestId('window-titlebar')).toHaveCount(0);

    // Exact 4-tab order: Chaldea -> 任务 -> 战斗 -> AI 助手 (default active: Chaldea)
    const tabs = await nav.getByRole('tab').all();
    expect(tabs.length).toBe(4);
    const labels = await Promise.all(tabs.map((tab) => tab.getAttribute('aria-label')));
    expect(labels).toEqual(['Chaldea', '任务', '战斗', 'AI 助手']);
    await expect(tabs[0]).toHaveAttribute('aria-selected', 'true');

    const bounds = (await nav.boundingBox())!;
    expect(bounds.y).toBeGreaterThan(viewport.height / 2);
    expect(bounds.y + bounds.height).toBeCloseTo(viewport.height, 0);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    for (const tab of tabs) {
      expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expect(tab.locator('.fgaa-navigation-label')).toBeVisible();
    }

    // Settings moved out of bottom bar into unified global sidebar (all sections always present)
    await page.locator('#fgaa-mobile-menu-button').click();
    const drawer = page.getByRole('dialog', { name: '导航菜单', exact: true });
    await expect(drawer).toBeVisible();
    // On Chaldea page, only Chaldea section is expanded by default; Settings section is collapsed until tapped
    await expect(drawer.locator('#fgaa-drawer-section-chaldea')).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer.locator('#fgaa-drawer-section-battle')).toHaveAttribute('aria-expanded', 'false');
    await expect(drawer.locator('#fgaa-drawer-section-settings')).toHaveAttribute('aria-expanded', 'false');
    await drawer.locator('#fgaa-drawer-section-settings').click();
    await drawer.locator('#fgaa-drawer-settings').click();
    await expect(drawer).not.toBeVisible();

    const content = (await page.locator('#fgaa-page-settings').boundingBox())!;
    expect(content.y + content.height).toBeLessThanOrEqual(bounds.y + 1);

    // Hierarchical mobile settings hub + drill-down into FGA (single topbar!)
    await page.locator('#settings-cat-fgaa-fga').click();
    await expect(page.getByText('战斗与停止条件')).toBeVisible();
    await expect(page.locator('#fgaa-mobile-back-button')).toBeVisible();

    // Switch via bottom bar to Battle
    await page.getByRole('tab', { name: '战斗', exact: true }).click();
    await expect(page.getByRole('tab', { name: '战斗', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.screenshot({ path: `test-results/android-bottom-nav-${viewport.width}.png` });
  });
}

test('Desktop retains the top navigation with text', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  const nav = page.getByRole('tablist');
  await expect(nav).not.toHaveClass(/fgaa-product-navigation-bottom/);
  expect((await nav.boundingBox())!.y).toBeLessThan(100);
  await expect(nav.getByRole('tab', { name: '全局设置', exact: true })).toBeVisible();
});
