import { test, expect } from '@playwright/test';

test('empty legacy settings are collapsed and can be opened without changing the configuration', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  const legacy = page.locator('details').filter({ has: page.locator('summary', { hasText: '历史兼容（FGA）' }) });
  await expect(legacy).not.toHaveAttribute('open');
  await expect(page.getByRole('region', { name: '助战选择', exact: true })).toHaveCount(0);
  await legacy.locator('summary').click();
  await expect(page.getByRole('region', { name: '助战选择', exact: true })).toBeVisible();
  await legacy.locator('summary').click();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(legacy).not.toHaveAttribute('open');
});

test('nonempty legacy configuration opens automatically and collapse preserves references', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const data = {
    autoskill_name: '旧配置', autoskill_cmd: 'a1', battle_config_mat: ['Bone'],
    support_pref_servant_list: ['missing/from-old-device.png'], support_pref_ce_mlb: true,
    fgaa_chaldea: { version: 2, region: 'cn', unknownIds: [999999999] },
  };
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'legacy.fga', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)),
  });
  const legacy = page.locator('details').filter({ has: page.locator('summary', { hasText: '历史兼容（FGA）' }) });
  await expect(legacy).toHaveAttribute('open');
  await expect(legacy).toContainText('已有配置');
  await legacy.locator('summary').click();
  await expect(legacy).not.toHaveAttribute('open');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(legacy).toHaveAttribute('open');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!));
  expect(saved.entries[0].data).toEqual(data);
  await legacy.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/fgaa-legacy-mobile.png' });
});
