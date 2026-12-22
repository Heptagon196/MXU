import { test, expect } from '@playwright/test';

const artifactDir =
  'C:/Users/hepta/.gemini/antigravity/brain/e6af7cc5-f42f-4439-827b-0a97bc5fdb9b/scratch/fgo_ui_verify';

test('FGO battle stage supports Skill Confirmation toggle, in-place drawers, attack phase, and Settings classic fallback', async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.removeItem('fgaa.editor-preferences.v1');
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();

  const editor = page.getByRole('dialog', { name: '技能顺序', exact: true });
  await expect(editor).toHaveClass(/fgo-stage/);

  // Skill Confirmation toggle in top-right defaults to OFF.
  const confirmToggle = editor.getByRole('button', { name: '使用技能确认', exact: true });
  await expect(confirmToggle).toBeVisible();
  await expect(confirmToggle).toHaveAttribute('aria-pressed', 'false');

  await page.screenshot({ path: `${artifactDir}/01_desktop_stage.png` });

  // Turn ON Skill Confirmation -> clicking any skill opens confirmation modal first.
  await confirmToggle.click();
  await expect(confirmToggle).toHaveAttribute('aria-pressed', 'true');
  await editor.getByRole('button', { name: '从者 1 技能 1', exact: true }).click();
  const confirmDialog = editor.getByRole('dialog', { name: '使用技能确认', exact: true });
  await expect(confirmDialog).toBeVisible();
  await page.screenshot({ path: `${artifactDir}/02_skill_confirm_modal.png` });
  await confirmDialog.getByRole('button', { name: '使用', exact: true }).click();

  // Unbound formation opens target selector -> choose servant 2.
  await editor.getByRole('button', { name: '从者 2', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('a2');

  // Turn OFF Skill Confirmation and test Master Skill in-place drawer + Order Change overlay.
  await confirmToggle.click();
  await expect(confirmToggle).toHaveAttribute('aria-pressed', 'false');
  await editor.getByRole('button', { name: '御主技能', exact: true }).click();
  await expect(editor.getByRole('button', { name: '御主技能 1', exact: true })).toBeVisible();
  await page.screenshot({ path: `${artifactDir}/03_master_drawer.png` });
  await editor.getByRole('button', { name: '换人', exact: true }).click();
  await expect(editor.getByRole('group', { name: '前排位置' })).toBeVisible();
  await expect(editor.getByRole('group', { name: '后排位置' })).toBeVisible();
  await page.screenshot({ path: `${artifactDir}/04_order_change.png` });
  await editor.getByRole('button', { name: '换人', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('a2x11');

  // Attack phase with NP cards + chain preview + Back oval.
  await editor.getByRole('button', { name: '攻击', exact: true }).click();
  await editor.getByRole('button', { name: '宝具 1', exact: true }).click();
  await page.screenshot({ path: `${artifactDir}/05_attack_phase.png` });
  await editor.getByRole('button', { name: '返回', exact: true }).click();

  // Check compact Android landscape layout (915x412).
  await page.setViewportSize({ width: 915, height: 412 });
  await page.screenshot({ path: `${artifactDir}/06_mobile_landscape.png` });
  await editor.getByRole('button', { name: '完成编辑', exact: true }).click();

  // Verify Settings selector toggles Battle Stage Editor into Classic FGA color theme (no separate legacy editor mode).
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: 'FGA', exact: true }).click();
  const themeSelect = page.getByTestId('stage-theme-select');
  await expect(themeSelect).toBeVisible();
  await expect(themeSelect).toHaveValue('default');
  await themeSelect.selectOption('classic');
  await expect(themeSelect).toHaveValue('classic');

  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  const themedEditor = page.getByRole('dialog', { name: '技能顺序', exact: true });
  await expect(themedEditor).toHaveClass(/fgo-stage/);
  await expect(themedEditor).toHaveAttribute('data-stage-theme', 'classic');
  await expect(themedEditor.getByRole('button', { name: '从者 1 技能 1', exact: true })).toHaveCSS(
    'background-color',
    'rgb(198, 40, 40)',
  );
});
