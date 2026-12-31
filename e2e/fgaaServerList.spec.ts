import { test, expect } from '@playwright/test';

test('server filters group configurations and preserve explicit cross-server selection', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const values = [
    { autoskill_name: 'Z日服', battle_config_server: 'Jp' },
    { autoskill_name: '国服配置', battle_config_server: 'Cn' },
    { autoskill_name: 'A日服', battle_config_server: 'Jp' },
    { autoskill_name: '通用配置' },
  ].map((value) => ({ ...value, autoskill_cmd: 'a1' }));
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles(
    values.map((value, index) => ({
      name: `${index}.fga`,
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(value)),
    })),
  );
  const list = page.getByRole('complementary');
  const filters = page.getByRole('group', { name: '配置列表区服筛选' });
  await expect(list.getByRole('heading')).toHaveText(['不限区服', '日服', '国服']);
  await expect(list.locator('button[aria-pressed]').filter({ hasText: /日服.*a1/ })).toHaveText([
    'A日服a1',
    'Z日服a1',
  ]);
  await filters.getByRole('button', { name: '日服', exact: true }).click();
  await expect(list.getByRole('button', { name: '国服配置 a1', exact: true })).toHaveCount(0);
  await page.getByTestId('battle-library-list-more-btn').click();
  await page.getByRole('menuitem', { name: '批量选择', exact: true }).click();
  await page.getByRole('button', { name: '选择当前区服配置', exact: true }).click();
  await expect(list.getByRole('checkbox')).toHaveCount(2);
  await filters.getByRole('button', { name: '国服', exact: true }).click();
  await expect(list).toContainText('另有 2 个已选配置在其他区服');
  await expect(list.getByRole('checkbox')).not.toBeChecked();
  await list.getByRole('button', { name: '国服配置 a1', exact: true }).click();
  await expect(list.getByRole('checkbox')).toBeChecked();
  await list.getByRole('button', { name: '国服配置 a1', exact: true }).click();
  await expect(list.getByRole('checkbox')).not.toBeChecked();
  await page.screenshot({ path: 'test-results/fgaa-server-filter-mobile.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: '删除所选（2）', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除配置' });
  await expect(dialog).toContainText('Z日服、A日服');
  await expect(dialog).not.toContainText('国服配置');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await filters.getByRole('button', { name: '日服', exact: true }).click();
  await page.getByRole('button', { name: '取消当前区服选择', exact: true }).click();
  await expect(page.getByRole('button', { name: '删除所选（0）', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  expect(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!).entries.map(
        (entry: { data: unknown }) => entry.data,
      ),
    ),
  ).toEqual(values);
});
