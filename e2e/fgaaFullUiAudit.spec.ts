import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

const OUT = 'test-results/ui-audit';

test('Capture full FGAA UI audit across ALL screens in Light and Dark themes', async ({ page }) => {
  test.setTimeout(120000);
  await page.route('**/api/interface', (route) =>
    route.fulfill({
      json: { interface: createFgaInterface(), translations: {}, basePath: '', dataPath: '/fixture' },
    }),
  );
  await page.route('**/api/config', (route) => route.fulfill({ status: 404 }));
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.removeItem('fgaa.editor-preferences.v1');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await skipBtn.click();
  }

  // 1. Battle Config Page (create a battle config first)
  await page.getByRole('tab', { name: '战斗', exact: true }).click();
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/01_battle_page_mobile.png` });

  // Enable CN region in ChaldeaBattleSettings so Formation Editor button is enabled
  await page.getByLabel('数据区服').selectOption({ label: '国服' });
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/01b_battle_page_chaldea_mobile.png` });

  // 2. Formation Editor (Mobile Portrait 390x844)
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const formationDialog = page.locator('.fgaa-formation');
  await expect(formationDialog).toBeVisible();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/02_formation_party_mobile.png` });

  // 3. Formation Editor -> Member Detail (Mobile)
  await formationDialog.locator('.formation-position').first().click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/03_formation_member_mobile.png` });
  await formationDialog.locator('header button').first().click();

  // 4. Formation Editor -> Turns tab (Mobile)
  await formationDialog.locator('.formation-workspace-tabs button').nth(1).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/04_formation_turns_mobile.png` });

  // 5. Formation Editor -> Check tab (Mobile)
  await formationDialog.locator('.formation-workspace-tabs button').nth(2).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/05_formation_check_mobile.png` });

  // 6. Formation Editor Desktop (1280x720)
  await formationDialog.locator('.formation-workspace-tabs button').nth(0).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/06_formation_party_desktop.png` });
  await formationDialog.locator('header button.confirm').click();

  // 7. Battle Stage Editor in Mobile Landscape (844x390)
  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  const stage = page.getByRole('dialog', { name: '技能顺序', exact: true });
  await expect(stage).toBeVisible();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/07_stage_landscape_main.png` });

  // 8. Battle Stage -> Skill Target Modal
  await stage.getByRole('button', { name: '从者 1 技能 1', exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/08_stage_landscape_target.png` });
  await stage.getByRole('button', { name: '从者 2', exact: true }).click();

  // 9. Battle Stage -> Master Drawer
  await stage.getByRole('button', { name: '御主技能', exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/09_stage_landscape_master.png` });

  // 10. Battle Stage -> Order Change Modal
  await stage.getByRole('button', { name: '换人', exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/10_stage_landscape_swap.png` });
  await stage.getByRole('button', { name: '取消', exact: true }).click();

  // 11. Battle Stage -> Attack Phase
  await stage.getByRole('button', { name: '攻击', exact: true }).click();
  await stage.getByRole('button', { name: '宝具 1', exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/11_stage_landscape_attack.png` });

  // 12. Battle Stage Desktop (1280x720)
  await stage.getByRole('button', { name: '返回', exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/12_stage_desktop_main.png` });
  await stage.getByRole('button', { name: '完成编辑', exact: true }).click();

  // Back to Mobile Portrait 390x844 for Tasks, AI, Drawer, Logs, Settings
  await page.setViewportSize({ width: 390, height: 844 });

  // 13. Tasks Page (Collapsed)
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/13_tasks_mobile.png` });

  // 14. Tasks Page (Expanded connection)
  const connToggle = page.locator('#fgaa-mobile-connection-toggle');
  if (await connToggle.isVisible().catch(() => false)) {
    await connToggle.click();
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${OUT}/14_tasks_expanded_mobile.png` });
    await connToggle.click();
  }

  // 15. AI Assistant -> Chat
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/15_ai_chat_mobile.png` });

  // 16. AI Assistant -> Schedule ("定时")
  await page.locator('#fgaa-ai-tab-plans').click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/16_ai_schedule_mobile.png` });

  // 17. AI Assistant -> Tasks
  await page.locator('#fgaa-ai-tab-tasks').click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/17_ai_tasks_mobile.png` });
  await page.locator('#fgaa-ai-tab-chat').click();

  // 18. Global Sidebar Drawer
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${OUT}/18_sidebar_drawer_mobile.png` });

  // 19. Logs Page (via Drawer)
  const logsBtn = page.locator('#fgaa-drawer-logs');
  if (await logsBtn.isVisible().catch(() => false)) {
    await logsBtn.click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}/19_logs_mobile.png` });
  }

  // 20. Settings Hub (via Drawer)
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.waitForTimeout(150);
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/20_settings_hub_mobile.png` });

  // 21. Settings -> AI Assistant Subpage
  const aiSettingsRow = page.getByRole('button', { name: /AI 助手/ }).first();
  if (await aiSettingsRow.isVisible().catch(() => false)) {
    await aiSettingsRow.click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}/21_settings_ai_mobile.png` });
    await page.locator('#fgaa-mobile-back-button').click();
    await page.waitForTimeout(150);
  }

  // Switch to real Dark Theme via Settings -> 外观 -> 深色
  await page.locator('#settings-cat-appearance').click();
  await page.waitForTimeout(150);
  await page.getByRole('button', { name: /深色/ }).first().click();
  await page.waitForTimeout(200);
  await page.locator('#fgaa-mobile-back-button').click();
  await page.waitForTimeout(150);

  // 22. Dark Mode -> Settings Hub
  await page.screenshot({ path: `${OUT}/22_dark_settings_mobile.png` });

  // 23. Dark Mode -> Tasks
  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/23_dark_tasks_mobile.png` });

  // 24. Dark Mode -> AI Assistant
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/24_dark_ai_mobile.png` });

  // 25. Dark Mode -> Battle Config
  await page.getByRole('tab', { name: '战斗', exact: true }).click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/25_dark_battle_mobile.png` });

  // 26. Dark Mode -> Formation Editor
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  await expect(formationDialog).toBeVisible();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/26_dark_formation_mobile.png` });
  await formationDialog.locator('header button.confirm').click();

  // 27. Dark Mode -> Battle Stage Landscape
  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  await expect(stage).toBeVisible();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${OUT}/27_dark_stage_landscape.png` });
});
