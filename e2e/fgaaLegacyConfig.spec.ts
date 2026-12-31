import { test, expect } from '@playwright/test';

test('empty legacy settings are collapsed and can be opened without changing the configuration', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  const supportCard = page.getByTestId('unified-support-card');
  await expect(supportCard).toBeVisible();
  const legacyToggle = supportCard.getByTestId('legacy-fga-support-toggle');
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(supportCard.getByRole('button', { name: /从者匹配项/ })).toHaveCount(0);
  await legacyToggle.click();
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(supportCard.getByRole('button', { name: /从者匹配项/ })).toBeVisible();
  await legacyToggle.click();
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'false');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'false');
});

test('nonempty legacy configuration surfaces summary badges and collapse preserves references', async ({ page }) => {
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
  const supportCard = page.getByTestId('unified-support-card');
  await expect(supportCard.getByRole('switch', { name: '礼装必须满破', exact: true })).toBeChecked();
  const legacyCompat = supportCard.getByTestId('legacy-fga-support-compat');
  const legacyToggle = supportCard.getByTestId('legacy-fga-support-toggle');
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(legacyToggle).toContainText('已配 1 项');
  await expect(page.getByTestId('advanced-strategy-badges')).toContainText('素材统计 1 项');
  await legacyToggle.click();
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(legacyCompat).toContainText('missing/from-old-device.png');
  await legacyToggle.click();
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'false');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(legacyToggle).toContainText('已配 1 项');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!));
  expect(saved.entries[0].data).toEqual(data);
  await legacyCompat.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/fgaa-legacy-mobile.png' });
});
