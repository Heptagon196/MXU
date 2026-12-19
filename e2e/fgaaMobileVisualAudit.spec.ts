import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

test('Mobile visual tour across all redesigned FGAA pages (390x844)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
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

  // Wait briefly to see if Chaldea startup download overlay appears; capture it if visible, then skip
  const overlay = page.locator('#fgaa-chaldea-startup-overlay');
  try {
    await overlay.waitFor({ state: 'visible', timeout: 4000 });
    await page.screenshot({ path: 'test-results/audit-01-startup-overlay.png' });
    await page.locator('#fgaa-chaldea-startup-skip').click();
    await expect(overlay).toHaveCount(0);
  } catch {
    await page.screenshot({ path: 'test-results/audit-01-chaldea-home.png' });
  }

  // 2. Tasks page (compact connection bar collapsed by default)
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await expect(page.locator('#fgaa-mode-local')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-02-tasks-collapsed.png' });

  // 3. Tasks page with connection details expanded
  await page.locator('#fgaa-mobile-connection-toggle').click();
  await page.screenshot({ path: 'test-results/audit-03-tasks-expanded.png' });
  await page.locator('#fgaa-mobile-connection-toggle').click();

  // 4. Live screenshot modal
  await page.locator('#fgaa-mobile-screenshot-button').click();
  await expect(page.locator('#fgaa-mobile-screenshot-modal')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-04-screenshot-modal.png' });
  await page.keyboard.press('Escape');

  // 5. Global Sidebar (from Battle page so contextual Battle list is also visible!)
  await page.getByRole('tab', { name: '战斗', exact: true }).click();
  await page.locator('#fgaa-mobile-menu-button').click();
  await expect(page.getByRole('dialog', { name: '导航菜单', exact: true })).toBeVisible();
  await page.waitForTimeout(260);
  await page.screenshot({ path: 'test-results/audit-05-global-sidebar.png' });

  // 6. Dedicated Run Logs page via Global Sidebar
  await page.locator('#fgaa-drawer-logs').click();
  await expect(page.locator('#fgaa-page-logs')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-06-logs-page.png' });

  // 7. AI Assistant -> Schedule ("定时") tab
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await page.locator('#fgaa-ai-tab-plans').click();
  await expect(page.getByText('定时执行策略')).toBeVisible();
  await page.waitForTimeout(220);
  await page.screenshot({ path: 'test-results/audit-07-ai-schedule.png' });

  // 8. Settings Level 1 Hub
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-settings').click();
  await expect(page.locator('#settings-cat-fgaa-fga')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-08-settings-hub.png' });

  // 9. Settings Search
  await page.locator('#fgaa-settings-search').fill('微调');
  await page.screenshot({ path: 'test-results/audit-09-settings-search.png' });
  await page.locator('#fgaa-settings-search').fill('');

  // 10. Settings Level 2: FGA Automation
  await page.locator('#settings-cat-fgaa-fga').click();
  await expect(page.getByText('战斗与停止条件')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-10-settings-fga.png' });

  // 11. Settings Level 2: AI Assistant
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('#settings-cat-fgaa-ai').click();
  await expect(page.getByText('启用 AI 助手')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-11-settings-ai.png' });

  // 12. Settings Search jump -> Level 4 Fine-tune
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('#fgaa-settings-search').fill('微调');
  await page.getByRole('button', { name: /微调/ }).first().click();
  await expect(page.getByText('重置全部微调设置')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-12-settings-finetune.png' });
});
