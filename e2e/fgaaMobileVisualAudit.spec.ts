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

  // 2. Tasks page (compact connection bar with mode switch & capsule)
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await expect(page.locator('#fgaa-bar-mode-local')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-02-tasks-collapsed.png' });

  // 3. Tasks page with unified AndroidConnectionModal opened
  await page.locator('#fgaa-connection-capsule').click();
  await expect(page.locator('#fgaa-connection-capsule')).toHaveAttribute('aria-expanded', 'true');
  await page.screenshot({ path: 'test-results/audit-03-tasks-expanded.png' });
  await page.keyboard.press('Escape');
  await expect(page.locator('#fgaa-connection-capsule')).toHaveAttribute('aria-expanded', 'false');

  // 4. Live screenshot modal
  await page.locator('#fgaa-mobile-screenshot-button').click();
  await expect(page.locator('#fgaa-mobile-screenshot-modal')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-04-screenshot-modal.png' });
  await page.keyboard.press('Escape');

  // 5. Global Sidebar from Battle page (Battle expanded; Chaldea/Tasks/Settings collapsed & present)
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
  await expect(page.getByText('定时策略与弹窗提醒')).toBeVisible();
  await page.waitForTimeout(220);
  await page.screenshot({ path: 'test-results/audit-07-ai-schedule.png' });

  // 8. Settings Level 1 Hub (via expanding Settings section in Global Sidebar)
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();
  await expect(page.locator('#settings-cat-fgaa-fga')).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-08-settings-hub.png' });

  // 9. Settings Level 2: AI Assistant -> add provider via preset picker, save, drill into Level 3 "规划与执行模型"
  await page.locator('#settings-cat-fgaa-ai').click();
  await expect(page.getByText('启用 AI 助手')).toBeVisible();
  await page.getByTestId('ai-add-provider-btn').click();
  const presetModal = page.getByTestId('ai-provider-preset-modal');
  await expect(presetModal).toBeVisible();
  await presetModal.getByRole('option', { name: /DeepSeek/ }).first().click();
  await expect(presetModal).toBeHidden();
  await page.getByRole('button', { name: /保存 AI 设置/ }).click();
  await page.locator('#fgaa-mobile-back-button').click();
  await page.getByRole('button', { name: /规划与执行模型/ }).click();
  // Verify SINGLE topbar (title = 规划与执行模型, no stacked headers)
  await expect(page.locator('header.fgaa-mobile-topbar h1')).toHaveText('规划与执行模型');
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/audit-11-settings-ai-models.png' });

  // Verify Save bar docks to true bottom when dirty (not mid-screen!)
  await page.locator('#fgaa-page-settings select').nth(1).selectOption({ index: 1 });
  const saveBtn = page.getByRole('button', { name: /保存 AI 设置/ });
  await expect(saveBtn).toBeVisible();
  const saveBox = (await saveBtn.boundingBox())!;
  const navBox = (await page.getByRole('tablist').boundingBox())!;
  expect(saveBox.y + saveBox.height).toBeGreaterThan(navBox.y - 60);
  await page.screenshot({ path: 'test-results/audit-11b-settings-ai-dirty-footer.png' });
  await saveBtn.click();

  // Verify Global Sidebar on Settings page auto-expands Settings section!
  await page.locator('#fgaa-mobile-menu-button').click();
  await expect(page.locator('#fgaa-drawer-section-settings')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#fgaa-drawer-section-battle')).toHaveAttribute('aria-expanded', 'false');
  await page.waitForTimeout(220);
  await page.screenshot({ path: 'test-results/audit-05b-sidebar-on-settings.png' });
  await page.keyboard.press('Escape');

  // Verify AI Assistant tab now immediately shows ready state (NO "尚未配置 AI 模型"!)
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await page.locator('#fgaa-ai-tab-chat').click();
  await expect(page.getByText(/尚未配置/)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /FGO 游戏助手/ })).toBeVisible();
  await page.screenshot({ path: 'test-results/audit-07b-ai-ready.png' });

  // 12. Back to Settings -> Search jump -> Level 4 Fine-tune
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();
  await page.locator('#fgaa-settings-search').fill('微调');
  await page.getByRole('button', { name: /微调/ }).first().click();
  await expect(page.locator('header.fgaa-mobile-topbar h1')).toHaveText('微调');
  await page.screenshot({ path: 'test-results/audit-12-settings-finetune.png' });
});
