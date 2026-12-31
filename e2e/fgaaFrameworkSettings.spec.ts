import { test, expect } from '@playwright/test';

test('framework settings share MXU state and preserve unsaved FGA fields across sections', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  const fineTuneToggle = page
    .getByTestId('fine-tune-custom-params-card')
    .getByRole('button', { name: /自定义精细参数/ });
  await expect(fineTuneToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('button', { name: '操作与等待', exact: true })).toHaveCount(0);
  await fineTuneToggle.click();
  await expect(fineTuneToggle).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await page.getByLabel('等待时间倍率（%）', { exact: true }).fill('130');
  await page.locator('#fgaa-page-settings').getByRole('button', { name: '高级', exact: true }).click();
  await page.locator('#fgaa-page-settings').getByRole('button', { name: 'FGA', exact: true }).last().click();
  await page.getByRole('button', { name: /^存储/ }).click();
  const storage = page.getByRole('region', { name: '存储', exact: true });
  await expect(storage).toContainText('数据目录');
  await expect(storage).toContainText('图片目录选择需要在 PC 或 Android 应用中使用');
  await expect(storage.getByTestId('legacy-support-images-card')).toHaveCount(0);
  await page.locator('#fgaa-page-settings').getByRole('button', { name: 'FGA', exact: true }).last().click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  await expect(fineTuneToggle).toHaveAttribute('aria-expanded', 'false');
  await fineTuneToggle.click();
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await expect(page.getByLabel('等待时间倍率（%）', { exact: true })).toHaveValue('130');

  const nav = page.locator('#fgaa-page-settings').getByRole('navigation', { name: '设置', exact: true });
  await nav.getByRole('button', { name: '外观', exact: true }).click();
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toHaveCount(0);
  await expect(nav.getByRole('button', { name: '外观', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '深色', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await nav.getByRole('button', { name: 'FGA', exact: true }).click();
  await expect(page.getByLabel('等待时间倍率（%）', { exact: true })).toHaveValue('130');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await page.getByRole('tab', { name: '自动化', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await nav.getByRole('button', { name: '外观', exact: true }).click();
  await page.screenshot({ path: 'test-results/fgaa-framework-settings.png', fullPage: true });
});
