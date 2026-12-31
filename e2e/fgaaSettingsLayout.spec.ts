import { test, expect } from '@playwright/test';

test('Desktop settings uses structured category rail with instant search', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();

  const root = page.locator('#fgaa-page-settings');
  const nav = root.getByRole('navigation', { name: '设置', exact: true });
  await expect(nav).toBeVisible();
  const expectedTopCategories = ['FGA', 'AI 助手', 'Chaldea', '外观', '通用', '云端与协作', '下载与维护', '关于'];
  await expect(nav.getByRole('button')).toHaveCount(expectedTopCategories.length);
  for (const label of expectedTopCategories) {
    await expect(nav.getByRole('button', { name: label, exact: true })).toBeVisible();
  }

  await nav.getByRole('button', { name: '云端与协作', exact: true }).click();
  await expect(root.locator('#settings-sub-fgaa-sync')).toBeVisible();
  await expect(root.locator('#settings-sub-fgaa-agent-console')).toBeVisible();
  await expect(root.locator('#settings-sub-fgaa-ugc')).toBeVisible();

  await nav.getByRole('button', { name: '下载与维护', exact: true }).click();
  await expect(root.locator('#settings-sub-fgaa-navigation')).toBeVisible();
  await expect(root.locator('#settings-sub-fgaa-privacy')).toBeVisible();
  await expect(root.getByRole('button', { name: /高级网络（Web 服务）/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(root.getByRole('button', { name: /调试/ }).first()).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  await nav.getByRole('button', { name: 'FGA', exact: true }).click();
  await expect(root.getByText('战斗与停止条件')).toBeVisible();
  await expect(root.getByText('子分类与高级选项')).toBeVisible();
  await expect(root.getByTestId('global-settings-expand-server-scope')).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(
    root.getByTestId('more-battle-preferences-card').getByRole('button', { name: /更多战斗偏好/ }),
  ).toHaveAttribute('aria-expanded', 'false');

  await nav.getByRole('button', { name: 'Chaldea', exact: true }).click();
  await expect(root.getByText('原生图鉴数据缓存')).toBeVisible();
  await expect(root.getByRole('button', { name: '检查更新', exact: true })).toBeVisible();

  await root.locator('#fgaa-settings-search').fill('微调');
  await expect(nav.getByRole('button', { name: /微调/ }).first()).toBeVisible();
  await nav.getByRole('button', { name: /微调/ }).first().click();
  await expect(root.getByText('重置全部微调设置')).toBeVisible();
  await expect(root.getByTestId('fine-tune-presets')).toBeVisible();
  await expect(
    root.getByTestId('fine-tune-custom-params-card').getByRole('button', { name: /自定义精细参数/ }),
  ).toHaveAttribute('aria-expanded', 'false');

  await page.screenshot({ path: 'test-results/settings-layout-1360.png' });
});

test('Mobile settings uses hierarchical drill-down hub and search', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');
  // Dismiss startup Chaldea download overlay if shown during test
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();

  const root = page.locator('#fgaa-page-settings');
  await expect(root.locator('#settings-cat-fgaa-fga')).toBeVisible();
  await expect(root.locator('#settings-cat-fgaa-ai')).toBeVisible();
  await expect(root.locator('#settings-cat-fgaa-chaldea')).toBeVisible();
  await expect(root.locator('#settings-cat-fgaa-connect')).toBeVisible();
  await expect(root.locator('#settings-cat-maintenance')).toBeVisible();
  await expect(root.locator('#settings-cat-fgaa-navigation')).toHaveCount(0);
  await expect(root.locator('#settings-cat-fgaa-agent-console')).toHaveCount(0);

  // Search jump into fine-tune nested subpage: strictly ONE topbar with Back + Reset action
  await root.locator('#fgaa-settings-search').fill('微调');
  await root.getByRole('button', { name: /微调/ }).first().click();
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await expect(page.locator('#fgaa-mobile-back-button')).toBeVisible();
  await expect(page.locator('header.fgaa-mobile-topbar').getByRole('button', { name: '重置全部微调设置' })).toBeVisible();

  await page.screenshot({ path: 'test-results/settings-layout-390.png' });
});

test('Android general settings renders burn-in protection controls without overflow in light and dark modes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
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

  // Inject Tauri IPC mock before opening General settings so DisplayCutoutSetting & OverlayBurnInSetting hydrate cleanly.
  await page.evaluate(() => {
    let state = { enabled: true, edgeTuck: true };
    const calls: Array<Record<string, unknown>> = [];
    Object.defineProperty(window, '__BURN_IN_CALLS__', { value: calls, configurable: true });
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === 'fgaa_display_cutout') return Boolean(args?.avoid ?? false);
          if (cmd === 'fgaa_overlay_burn_in_settings') {
            calls.push(args ?? {});
            if (typeof args?.enabled === 'boolean') state = { ...state, enabled: args.enabled };
            if (typeof args?.edgeTuck === 'boolean') state = { ...state, edgeTuck: args.edgeTuck };
            return { ...state };
          }
          return {};
        },
        transformCallback: () => 0,
        convertFileSrc: (p: string) => p,
      },
    });
  });

  const root = page.locator('#fgaa-page-settings');
  await root.locator('#fgaa-settings-search').fill('烧屏');
  await root.getByRole('button', { name: /通用/ }).first().click();

  const masterSwitch = page.getByRole('switch', { name: '悬浮按钮防烧屏' });
  const tuckSwitch = page.getByRole('switch', { name: '静置贴边半隐藏' });
  await expect(masterSwitch).toBeVisible();
  await expect(tuckSwitch).toBeVisible();
  await expect(masterSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(tuckSwitch).toHaveAttribute('aria-checked', 'true');

  // Toggle edge tuck off, then master off -> edge tuck becomes disabled.
  await tuckSwitch.click();
  await expect(tuckSwitch).toHaveAttribute('aria-checked', 'false');
  await masterSwitch.click();
  await expect(masterSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(tuckSwitch).toBeDisabled();

  // Verify zero horizontal overflow across portrait (390x844) and landscape (844x390), light & dark.
  for (const dark of [false, true]) {
    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
    }, dark);
    for (const vp of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);
    }
  }
});
