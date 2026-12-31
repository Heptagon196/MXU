import { test, expect } from '@playwright/test';

test('support storage imports grouped images, refreshes browsing and preserves duplicate files', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await expect(page.getByRole('button', { name: /^存储/ })).toBeVisible();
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
  const legacyToggle = storage
    .getByTestId('legacy-support-images-card')
    .getByRole('button', { name: /高级：旧版助战图片管理（FGA 兼容）/ });
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(storage.getByLabel('选择 PNG 图片')).toHaveCount(0);
  await legacyToggle.click();
  await expect(legacyToggle).toHaveAttribute('aria-expanded', 'true');

  await expect(storage.getByText('此类别暂无图片', { exact: true })).toBeVisible();
  await expect(storage.getByTestId('support-image-browser-grid')).toHaveCount(0);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
    'base64',
  );
  await storage
    .getByLabel('选择 PNG 图片')
    .setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: png });
  await storage.getByTestId('support-import-group-input').fill('Custom');
  await expect(storage.getByTestId('support-import-name-input')).toHaveValue('portrait');
  await expect(storage.getByTestId('support-import-path-preview')).toContainText(
    'Custom/portrait.png',
  );
  await storage.getByRole('button', { name: '导入图片', exact: true }).click();
  await expect(storage.getByText('图片已导入，可在助战配置中选择。')).toBeVisible();
  const grid = storage.getByTestId('support-image-browser-grid');
  await expect(grid).toBeVisible();
  await expect(storage.getByRole('img', { name: 'Custom/portrait.png', exact: true })).toHaveCount(
    2,
  );
  await grid.locator('button[title="Custom/portrait.png"]').click();
  await expect(storage.getByTestId('support-image-browser-preview')).toBeVisible();
  await expect(storage.getByRole('img', { name: 'Custom/portrait.png', exact: true })).toHaveCount(
    3,
  );
  await storage.getByRole('button', { name: '导入图片', exact: true }).click();
  await expect(storage.getByRole('alert')).toContainText('导入失败');
  await expect(grid.getByRole('img', { name: 'Custom/portrait.png', exact: true })).toHaveCount(1);
  await expect(
    storage.getByTestId('support-image-browser-preview').getByRole('img', {
      name: 'Custom/portrait.png',
      exact: true,
    }),
  ).toHaveCount(1);
  const friendTab = storage
    .getByRole('group', { name: '浏览类别', exact: true })
    .getByRole('button', { name: '好友', exact: true });
  await friendTab.click();
  await expect(friendTab).toHaveAttribute('aria-pressed', 'true');
  await expect(storage.getByText('此类别暂无图片', { exact: true })).toBeVisible();
  await expect(storage.getByTestId('support-image-browser-grid')).toHaveCount(0);
  await expect(storage.getByRole('img')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/fgaa-support-storage.png', fullPage: true });
});
