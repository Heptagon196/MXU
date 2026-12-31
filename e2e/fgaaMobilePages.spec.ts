import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1000, height: 600 },
]) {
  test(`Android unified sidebar, tasks connection bar, screenshot modal, schedule & logs page at ${viewport.width}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.route('**/api/interface', (route) =>
      route.fulfill({
        json: { interface: createFgaInterface(), translations: {}, basePath: '', dataPath: '/fixture' },
      }),
    );
    await page.route('**/api/config', (route) => route.fulfill({ status: 404 }));
    await page.addInitScript(() => {
      localStorage.setItem('mxu-language', 'zh-CN');
      Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
    });
    await page.goto('/');
    const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
    if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

    // Default landing page is Chaldea (tab 0)
    await expect(page.getByRole('tab', { name: 'Chaldea', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Tasks page: compact connection bar above TaskList + connection modal + screenshot modal
    await page.getByRole('tab', { name: '任务', exact: true }).click();
    await expect(page.getByTestId('android-automation')).toBeVisible();
    await expect(page.locator('#fgaa-bar-mode-local')).toBeVisible();
    await expect(page.locator('#fgaa-bar-mode-virtual')).toBeVisible();
    await expect(page.locator('#fgaa-connection-capsule')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(page.locator('#fgaa-mobile-screenshot-modal')).toHaveCount(0);
    await page.locator('#fgaa-mobile-screenshot-button').click();
    await expect(page.locator('#fgaa-mobile-screenshot-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#fgaa-mobile-screenshot-modal')).toHaveCount(0);

    // Battle page: global sidebar contains ALL sections, auto-expanding Battle and collapsing others
    await page.getByRole('tab', { name: '战斗', exact: true }).click();
    await page.locator('#fgaa-mobile-menu-button').click();
    const drawer = page.getByRole('dialog', { name: '导航菜单', exact: true });
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('#fgaa-drawer-section-battle')).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer.locator('#fgaa-drawer-section-chaldea')).toHaveAttribute('aria-expanded', 'false');
    await expect(drawer.locator('#fgaa-drawer-section-workspace')).toHaveAttribute('aria-expanded', 'false');
    await expect(drawer.locator('#fgaa-drawer-section-settings')).toHaveAttribute('aria-expanded', 'false');
    await expect(drawer.getByTestId('battle-library-new-btn')).toBeVisible();
    await expect(drawer.getByTestId('battle-library-acquire-btn')).toBeVisible();
    await drawer.getByTestId('battle-library-list-more-btn').click();
    await expect(drawer.getByRole('menuitem', { name: /导出全部/ })).toBeVisible();
    await drawer.getByTestId('battle-library-list-more-btn').click();
    // User can manually expand Chaldea right from Battle page!
    await drawer.locator('#fgaa-drawer-section-chaldea').click();
    await expect(drawer.locator('#fgaa-drawer-chaldea-servants')).toBeVisible();

    // Dedicated Run Logs page via global sidebar
    await drawer.locator('#fgaa-drawer-logs').click();
    await expect(drawer).not.toBeVisible();
    await expect(page.locator('#fgaa-page-logs')).toBeVisible();

    // AI Assistant Schedule ("定时") engine via bottom bar
    await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
    await page.locator('#fgaa-ai-tab-plans').click();
    await expect(page.getByText('定时策略与弹窗提醒')).toBeVisible();

    await page.screenshot({ path: `test-results/android-pages-${viewport.width}.png` });
  });
}
