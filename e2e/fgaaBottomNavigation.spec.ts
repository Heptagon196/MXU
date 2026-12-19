import { test, expect } from '@playwright/test';

for (const viewport of [
  { width: 390, height: 844 },
  { width: 844, height: 390 },
]) {
  test(`Android standard bottom navigation reserves space at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
    await page.goto('/');
    await page.evaluate(() => Object.defineProperty(window, '__FGAA_ANDROID__', { value: true }));
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    const nav = page.getByRole('tablist');
    await expect(nav).toHaveClass(/fgaa-product-navigation-bottom/);
    await expect(page.getByTestId('window-titlebar')).toHaveCount(0);
    const bounds = (await nav.boundingBox())!;
    const content = (await page.locator('#fgaa-page-settings').boundingBox())!;
    expect(bounds.y).toBeGreaterThan(viewport.height / 2);
    expect(content.y + content.height).toBeLessThanOrEqual(bounds.y + 1);
    expect(bounds.y + bounds.height).toBeCloseTo(viewport.height, 0);
    await expect(nav).not.toHaveClass(/k-toolbar/);
    const label = nav.locator('.fgaa-navigation-label').first();
    if (viewport.height > viewport.width) await expect(label).toBeHidden();
    else await expect(label).toBeVisible();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    for (const tab of await nav.getByRole('tab').all()) {
      expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await page.getByRole('button', { name: /打开.*导航/ }).click();
    await page.getByRole('navigation',{name:'设置',exact:true}).getByRole('button',{name:'FGA',exact:true}).click();
    const save = page.locator('.fga-global-settings button[type="submit"]');
    await save.scrollIntoViewIfNeeded();
    await expect(save).toBeVisible();
    const saveBounds = (await save.boundingBox())!;
    expect(saveBounds.y + saveBounds.height).toBeLessThanOrEqual(bounds.y);
    await save.click({ trial: true });
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    await expect(page.getByRole('tab', { name: '战斗配置', exact: true })).toHaveAttribute(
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
