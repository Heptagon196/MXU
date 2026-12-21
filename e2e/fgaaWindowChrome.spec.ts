import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

test('automation onboarding disappears on other tabs without being marked complete', async ({ page }) => {
  await page.route('**/api/interface', route => route.fulfill({json:{interface:createFgaInterface(),translations:{},basePath:'',dataPath:'/fixture'}}));
  await page.route('**/api/config', route => route.fulfill({status:404}));
  await page.addInitScript(() => localStorage.setItem('mxu-language','zh-CN'));
  await page.goto('/');
  await expect(page.locator('.driver-popover')).toBeVisible();
  // The tour itself captures pointer input. Exercise the same tab handler as
  // keyboard navigation / host page changes while the tour is open.
  await page.getByRole('tab',{name:'全局设置',exact:true}).evaluate((tab:HTMLElement)=>tab.click());
  await expect(page.locator('.driver-popover')).toHaveCount(0);
  await page.getByRole('tab',{name:'战斗配置',exact:true}).click();
  await expect(page.locator('.driver-overlay')).toHaveCount(0);
  await page.getByRole('tab',{name:'自动化',exact:true}).click();
  await expect(page.locator('.driver-popover')).toBeVisible();
});

test('desktop window title bar stays above feature navigation across every tab', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language','zh-CN'));
  await page.goto('/');
  await expect(page.getByRole('tab', {name:'自动化',exact:true})).toBeVisible();
  // Keep WebUI transport for page data; enable desktop chrome after startup.
  // Window-control behavior is checked separately in the native Windows app.
  await page.evaluate(() => Object.defineProperty(window,'__TAURI__',{value:{},configurable:true}));
  for (const name of ['战斗配置','Chaldea','全局设置','自动化']) {
    await page.getByRole('tab',{name,exact:true}).click();
    const title = page.getByTestId('window-titlebar');
    await expect(title).toHaveCount(1);
    await expect(title).toBeVisible();
    const top=(await title.boundingBox())!, nav=(await page.getByRole('tablist', { name: '功能导航' }).boundingBox())!;
    expect(top.y).toBe(0);
    expect(nav.y).toBeGreaterThanOrEqual(top.y+top.height);
    expect(await title.evaluate(el=>el.parentElement?.classList.contains('fgaa-product-shell'))).toBe(true);
  }
  await page.screenshot({path:'test-results/desktop-window-chrome.png'});
});
