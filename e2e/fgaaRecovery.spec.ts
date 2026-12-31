import { test, expect } from '@playwright/test';

test('global settings can reload after a failed save and restore the previous draft explicitly', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    sessionStorage.setItem('fail-settings-write', 'yes');
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'fgaa.global-settings.v1' && sessionStorage.getItem('fail-settings-write'))
        throw new Error('Storage full');
      return original.call(this, key, value);
    };
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  const fineTuneToggle = page
    .getByTestId('fine-tune-custom-params-card')
    .getByRole('button', { name: /自定义精细参数/ });
  await expect(fineTuneToggle).toHaveAttribute('aria-expanded', 'false');
  await fineTuneToggle.click();
  await expect(fineTuneToggle).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  const multiplier = page.getByLabel('等待时间倍率（%）', { exact: true });
  await multiplier.fill('145');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.locator('span[role="status"]')).toContainText('保存失败');
  await page.evaluate(() => {
    sessionStorage.removeItem('fail-settings-write');
    localStorage.setItem(
      'fgaa.global-settings.v1',
      JSON.stringify({ version: 1, values: { wait_multiplier: 115 } }),
    );
  });
  await page.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect(multiplier).toHaveValue('115');
  await page.getByRole('button', { name: '恢复设置草稿', exact: true }).click();
  await expect(multiplier).toHaveValue('145');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.locator('span[role="status"]')).toHaveText('已保存');
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values.wait_multiplier,
    ),
  ).toBe(145);
});

test('failed save can reload a newer library and recover the draft as independent copies', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'fgaa.battle-library.v1',
      JSON.stringify({
        version: 1,
        entries: [{ id: 'existing', data: { autoskill_name: '旧版' } }],
      }),
    );
    sessionStorage.setItem('fail-library-write', 'yes');
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'fgaa.battle-library.v1' && sessionStorage.getItem('fail-library-write'))
        throw new Error('Storage full');
      return original.call(this, key, value);
    };
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page
    .getByRole('region', { name: '配置名称', exact: true })
    .getByRole('button')
    .first()
    .click();
  await page.getByRole('textbox', { name: '配置名称', exact: true }).fill('未保存草稿');
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('保存失败，编辑已保留');
  await page.evaluate(() => {
    sessionStorage.removeItem('fail-library-write');
    localStorage.setItem(
      'fgaa.battle-library.v1',
      JSON.stringify({
        version: 1,
        entries: [{ id: 'existing', data: { autoskill_name: '磁盘新版本' } }],
      }),
    );
  });
  await page.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '磁盘新版本',
  );
  await page.getByRole('button', { name: '将草稿恢复为副本', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '未保存草稿',
  );
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('已保存');
  const entries = await page.evaluate(
    () => JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!).entries,
  );
  expect(
    entries.map((entry: { data: { autoskill_name: string } }) => entry.data.autoskill_name),
  ).toEqual(['磁盘新版本', '未保存草稿']);
  expect(entries[0].id).not.toBe(entries[1].id);
});
