import { test, expect } from '@playwright/test';

test('Android file picker uses FGA-compatible MIME filters and allows multiple files', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.evaluate(() => Object.defineProperty(window, '__FGAA_ANDROID__', { value: true }));
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  const input = page.getByLabel('导入 .fga', { exact: true });
  await expect(input).toHaveAttribute('accept', 'application/json,application/octet-stream');
  await expect(input).toHaveAttribute('multiple', '');
});

test('multi-file import continues after invalid and oversized files and can retry the same file', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const first = { autoskill_name: '第一项', autoskill_cmd: 'a1', future: { keep: true } };
  const last = { autoskill_name: '最后一项', autoskill_cmd: 'b2' };
  const file = (name: string, content: string) => ({
    name,
    mimeType: 'application/json',
    buffer: Buffer.from(content),
  });
  const input = page.getByLabel('导入 .fga', { exact: true });
  await input.setInputFiles([
    file('first.fga', JSON.stringify(first)),
    file('broken.fga', '{'),
    file('large.fga', ' '.repeat(2 * 1024 * 1024 + 1)),
    file('last.fga', JSON.stringify(last)),
  ]);
  await expect(page.getByRole('alert')).toContainText('已导入 2 个配置，2 个文件失败');
  await expect(page.getByRole('alert')).toContainText('broken.fga、large.fga');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  const read = () =>
    page.evaluate(() =>
      JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!).entries.map(
        (entry: { data: unknown }) => entry.data,
      ),
    );
  expect(await read()).toEqual([first, last]);
  await input.setInputFiles(
    file('broken.fga', JSON.stringify({ autoskill_name: '已修复', autoskill_cmd: '' })),
  );
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(input).toBeEnabled();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  expect(await read()).toEqual([first, last, { autoskill_name: '已修复', autoskill_cmd: '' }]);
});
