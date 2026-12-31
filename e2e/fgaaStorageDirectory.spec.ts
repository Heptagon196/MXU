import { test, expect } from '@playwright/test';

test('data directory selection handles cancel, failure, change and default restoration', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();
  await page.locator('#settings-cat-fgaa-fga').click();
  await expect(page.getByRole('button', { name: /^存储/ })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(window, 'isTauri', { value: true });
    let root = '/private/data/fga';
    let picks = 0;
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string, args: { reset: boolean }) => {
          if (command === 'fgaa_android_system_theme') return;
          if (command === 'fgaa_support_storage_info')
            return {
              dataDirectory: root,
              configurationDirectory: '/private/data/fgaa',
              servants: 0,
              ces: 0,
              friends: 0,
            };
          if (
            command === 'fgaa_pending_support_captures' ||
            command === 'fgaa_list_support_image_files' ||
            command === 'fgaa_list_recordings'
          )
            return [];
          if (command === 'fgaa_choose_data_directory') {
            if (args.reset) {
              root = '/private/data/fga';
              return true;
            }
            picks++;
            if (picks === 1) return false;
            if (picks === 2) throw Error('Permission denied');
            root = 'content://test/tree/custom';
            return true;
          }
          throw Error(command);
        },
      },
    });
  });
  await page.getByRole('button', { name: /^存储/ }).click();
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  const storage = page.getByRole('region', { name: '存储', exact: true });
  await expect(
    storage
      .getByTestId('legacy-support-images-card')
      .getByRole('button', { name: /高级：旧版助战图片管理（FGA 兼容）/ }),
  ).toHaveAttribute('aria-expanded', 'false');
  const choose = storage.getByRole('button', { name: '更换数据目录', exact: true });
  await expect(storage.getByText('/private/data/fga', { exact: true })).toBeVisible();
  await choose.click();
  await expect(choose).toBeEnabled();
  await expect(storage.getByRole('alert')).toHaveCount(0);
  await choose.click();
  await expect(storage.getByRole('alert')).toContainText('无法切换数据目录');
  await expect(storage.getByText('/private/data/fga', { exact: true })).toBeVisible();
  await choose.click();
  await expect(storage.getByText('content://test/tree/custom', { exact: true })).toBeVisible();
  await expect(storage.getByText('/private/data/fgaa', { exact: true })).toBeVisible();
  await storage.getByRole('button', { name: '使用应用默认目录', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '使用应用默认目录', exact: true }).click();
  await expect(storage.getByText('/private/data/fga', { exact: true })).toBeVisible();
  await expect(storage.getByRole('alert')).toHaveCount(0);
});
