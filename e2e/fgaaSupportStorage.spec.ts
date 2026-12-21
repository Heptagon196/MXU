import { test, expect } from '@playwright/test';

test('support storage imports grouped images, refreshes browsing and preserves duplicate files', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(window, 'isTauri', { value: true });
    const images: Record<string, string> = {};
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string, args: { kind: string; name: string; data: string }) => {
          if (command === 'fgaa_pending_support_captures' || command === 'fgaa_list_recordings') return [];
          if (command === 'fgaa_support_storage_info')
            return {
              dataDirectory: '/test/data/fga',
              configurationDirectory: '/test/data/fgaa',
              servants: Object.keys(images).length,
              ces: 0,
              friends: 0,
            };
          if (command === 'fgaa_list_support_image_files')
            return Object.keys(images)
              .filter((key) => key.startsWith(`${args.kind}/`))
              .map((key) => key.slice(args.kind.length + 1));
          const key = `${args?.kind}/${args?.name}`;
          if (command === 'fgaa_import_support_image') {
            if (key in images) throw Error('Exists');
            images[key] = args.data;
            return;
          }
          if (command === 'fgaa_preview_support_image')
            return `data:image/png;base64,${images[key]}`;
          throw Error(command);
        },
      },
    });
  });
  await page.getByRole('button', { name: /^存储/ }).click();
  const storage = page.getByRole('region', { name: '存储', exact: true });
  await expect(storage.getByRole('combobox', { name: '已保存图片', exact: true })).toBeDisabled();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
    'base64',
  );
  await storage
    .getByLabel('选择 PNG 图片')
    .setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: png });
  await storage.getByLabel('保存名称').fill('Custom/portrait.png');
  await storage.getByRole('button', { name: '导入图片', exact: true }).click();
  await expect(storage.getByText('图片已导入，可在助战配置中选择。')).toBeVisible();
  await storage
    .getByRole('combobox', { name: '已保存图片', exact: true })
    .selectOption('Custom/portrait.png');
  await expect(storage.getByRole('img', { name: 'Custom/portrait.png', exact: true })).toHaveCount(
    2,
  );
  await storage.getByRole('button', { name: '导入图片', exact: true }).click();
  await expect(storage.getByRole('alert')).toContainText('导入失败');
  await expect(storage.getByRole('img', { name: 'Custom/portrait.png', exact: true })).toHaveCount(
    1,
  );
  await storage.getByRole('combobox', { name: '浏览类别', exact: true }).selectOption('friend');
  await expect(storage.getByRole('combobox', { name: '已保存图片', exact: true })).toBeDisabled();
  await expect(storage.getByRole('img')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/fgaa-support-storage.png', fullPage: true });
});
