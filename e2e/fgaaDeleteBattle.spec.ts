import { test, expect } from '@playwright/test';

test('battle deletion confirms, preserves other entries, persists and supports an empty library', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const first = { autoskill_name: '保留配置', autoskill_cmd: 'a1', unknown: { keep: [1, true] } };
  for (const value of [first, { autoskill_name: '待删除配置', autoskill_cmd: 'b2' }]) {
    await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
      name: 'sample.fga',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(value)),
    });
    await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
      value.autoskill_name,
    );
    await expect(page.getByLabel('导入 .fga', { exact: true })).toBeEnabled();
  }
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.getByTestId('battle-library-detail-more-btn').click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除配置' });
  await expect(dialog).toContainText('待删除配置');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '待删除配置',
  );
  await page.getByTestId('battle-library-detail-more-btn').click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '保留配置',
  );
  await expect(page.getByRole('status')).toHaveText('有未保存修改');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const data = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!),
  );
  expect(data.entries.map((entry: { data: unknown }) => entry.data)).toEqual([first]);
  await page.getByTestId('battle-library-detail-more-btn').click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!).entries),
  ).toEqual([]);
  await expect(page.getByTestId('battle-library-detail-more-btn')).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: '删除配置', exact: true })).toHaveCount(0);
});

test('batch deletion removes only checked configurations', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  for (const name of ['批次甲', '保留乙', '批次丙']) {
    await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
      name: 'sample.fga',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ autoskill_name: name, autoskill_cmd: 'a1' })),
    });
    await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(name);
    await expect(page.getByLabel('导入 .fga', { exact: true })).toBeEnabled();
  }
  await page.getByTestId('battle-library-list-more-btn').click();
  await page.getByRole('menuitem', { name: '批量选择', exact: true }).click();
  await page.getByRole('button', { name: '全选配置', exact: true }).click();
  await page.getByRole('checkbox', { name: '选择配置：保留乙', exact: true }).uncheck();
  await page.getByRole('button', { name: '删除所选（2）', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除配置' });
  await expect(dialog).toContainText('批次甲、批次丙');
  const confirmBounds = await dialog
    .getByRole('button', { name: '确认删除', exact: true })
    .boundingBox();
  expect(confirmBounds).not.toBeNull();
  expect(confirmBounds!.y + confirmBounds!.height).toBeLessThanOrEqual(844);
  await page.screenshot({ path: 'test-results/fgaa-batch-delete-mobile.png' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('checkbox', { name: '选择配置：批次甲', exact: true })).toBeChecked();
  await page.getByRole('button', { name: '删除所选（2）', exact: true }).click();
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText('保留乙');
  await expect(page.getByRole('button', { name: '删除所选（0）', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  const remaining = await page.evaluate(
    () => JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!).entries,
  );
  expect(
    remaining.map((entry: { data: { autoskill_name: string } }) => entry.data.autoskill_name),
  ).toEqual(['保留乙']);
});
