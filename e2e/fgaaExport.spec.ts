import { test, expect } from '@playwright/test';

test('batch export snapshots all or checked configurations and reports per-file failures', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const values = ['同名', '保留'].map((name) => ({
    autoskill_name: name,
    autoskill_cmd: 'a1',
    future: [1, true],
  }));
  await page
    .getByLabel('导入 .fga', { exact: true })
    .setInputFiles(
      values.map((value, index) => ({
        name: `${index}.fga`,
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(value)),
      })),
    );
  await page.evaluate(() => {
    let choices = 0;
    const batches: unknown[] = [];
    Object.defineProperty(window, 'isTauri', { value: true });
    Object.defineProperty(window, 'batchWrites', { value: batches });
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string, args: { files: { name: string; content: string }[] }) => {
          if (command === 'plugin:dialog|open') return ++choices === 1 ? null : 'C:\\exports';
          if (command === 'fgaa_export_battles') {
            batches.push(args);
            return { saved: args.files.length - 1, failed: [args.files[0].name], cancelled: false };
          }
          throw Error(command);
        },
      },
    });
  });
  const listMoreBtn = page.getByTestId('battle-library-list-more-btn');
  await listMoreBtn.click();
  await page.getByRole('menuitem', { name: '导出全部配置', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await listMoreBtn.click();
  const all = page.getByRole('menuitem', { name: '导出全部配置', exact: true });
  await expect(all).toBeEnabled();
  await all.click();
  await expect(page.getByRole('alert')).toContainText('已导出 1 个配置，1 个失败。');
  await listMoreBtn.click();
  await page.getByRole('menuitem', { name: '批量选择', exact: true }).click();
  const selected = page.getByRole('button', { name: '导出所选配置', exact: true });
  await expect(selected).toBeDisabled();
  await page.getByRole('checkbox', { name: '选择配置：保留', exact: true }).check();
  await selected.click();
  await expect(page.getByRole('alert')).toContainText('已导出 0 个配置，1 个失败。');
  const batches = await page.evaluate(
    () => Reflect.get(window, 'batchWrites') as { files: { content: string }[] }[],
  );
  expect(batches.map((batch) => batch.files.map((file) => JSON.parse(file.content)))).toEqual([
    values,
    [values[1]],
  ]);
});

test('native export handles cancellation and write failure, preserving FGA contents', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const original = { autoskill_name: '导出测试', autoskill_cmd: 'a1', future: { keep: true } };
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'probe.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(original)),
  });
  await page.evaluate(() => {
    let phase = 0;
    const writes: string[] = [];
    Object.defineProperty(window, 'isTauri', { value: true });
    Object.defineProperty(window, 'exportWrites', { value: writes });
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string, args: unknown) => {
          if (command === 'plugin:dialog|save')
            return ++phase === 1 ? null : 'content://test/export.fga';
          if (command === 'plugin:fs|write_text_file') {
            if (phase === 2) throw Error('No space');
            writes.push(new TextDecoder().decode(args as Uint8Array));
            return;
          }
          throw Error(command);
        },
      },
    });
  });
  const detailMoreBtn = page.getByTestId('battle-library-detail-more-btn');
  await detailMoreBtn.click();
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  await expect(page.getByText('战斗配置已导出。')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await detailMoreBtn.click();
  const exportItem = page.getByRole('menuitem', { name: '导出 .fga', exact: true });
  await expect(exportItem).toBeEnabled();
  await exportItem.click();
  await expect(page.getByRole('alert')).toContainText('导出失败');
  await detailMoreBtn.click();
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  await expect(page.getByText('战斗配置已导出。')).toBeVisible();
  const writes = await page.evaluate(() => Reflect.get(window, 'exportWrites') as string[]);
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0])).toEqual(original);
});
