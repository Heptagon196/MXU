import { test, expect } from '@playwright/test';

test('module settings are grouped and persist in the real Chaldea database', async ({ page }) => {
  test.skip(process.env.FGAA_CHALDEA_SMOKE !== '1', 'Requires built Chaldea module');
  test.setTimeout(90000);
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  const openSettings = async () => {
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    const categories = page.getByRole('navigation', { name: '设置' });
    await expect(categories.getByRole('button', { name: '外观', exact: true })).toBeVisible();
    await expect(categories.getByRole('button', { name: 'FGA', exact: true })).toBeVisible();
    await categories.getByRole('button', { name: 'Chaldea', exact: true }).click();
    await expect(page.getByRole('group', { name: '镜像源', exact: true })).toBeVisible({
      timeout: 45000,
    });
  };
  await page.goto('/');
  await openSettings();
  const mirror = page.getByLabel('游戏数据镜像', { exact: true });
  const original = await mirror.isChecked();
  await mirror.setChecked(!original);
  const additionalLabels = ['自动重置筛选', '允许鼠标拖动', '全局文本选择', '边缘滑动返回'];
  const originalAdditional: boolean[] = [];
  for (const label of additionalLabels) {
    const control = page.getByLabel(label, { exact: true });
    const checked = await control.isChecked();
    originalAdditional.push(checked);
    await control.setChecked(!checked);
  }
  const categories = page.getByRole('navigation', { name: '设置' });
  await categories.getByRole('button', { name: 'FGA', exact: true }).click();
  await expect(page.getByRole('group', { name: '战斗与停止条件', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'FGA', exact: true }).click();
  await expect(page.getByRole('button', { name: '微调', exact: true })).toBeVisible();
  await categories.getByRole('button', { name: 'Chaldea', exact: true }).click();
  await expect(mirror).toBeChecked({ checked: !original });
  await page.getByRole('button', { name: '保存 Chaldea 设置', exact: true }).click();
  await expect(page.getByText('已保存到 Chaldea', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/chaldea-settings.png', fullPage: true });
  await page.reload();
  await openSettings();
  await expect(mirror).toBeChecked({ checked: !original });
  await mirror.setChecked(original);
  for (const [index, label] of additionalLabels.entries()) {
    const control = page.getByLabel(label, { exact: true });
    await expect(control).toBeChecked({ checked: !originalAdditional[index] });
    await control.setChecked(originalAdditional[index]);
  }
  await page.getByRole('button', { name: '保存 Chaldea 设置', exact: true }).click();
  await expect(page.getByText('已保存到 Chaldea', { exact: true })).toBeVisible();
});

test('built Chaldea module starts inside the product tab', async ({ page }) => {
  test.skip(
    process.env.FGAA_CHALDEA_SMOKE !== '1',
    'Requires tools/build-chaldea.ps1 and a fresh MXU build',
  );
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  const frame = page.frameLocator('iframe[title="Chaldea"]');
  await expect(frame.locator('flt-glass-pane')).toBeAttached({ timeout: 60000 });
  await expect
    .poll(() => frame.locator('body').evaluate(() => location.pathname))
    .toBe('/chaldea/');
  const semantics = frame.locator('flt-semantics-placeholder');
  if (await semantics.count()) await semantics.press('Enter');
  await expect(frame.locator('flt-semantics')).not.toHaveCount(0, { timeout: 30000 });
  console.log('Chaldea semantics:', await frame.locator('body').innerText());
  await page.screenshot({ path: 'test-results/chaldea-module.png', fullPage: true });
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置' })
    .getByRole('button', { name: '外观', exact: true })
    .click();
  await page.getByRole('button', { name: '深色', exact: true }).click();
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await frame
    .locator('body')
    .evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  await page.screenshot({ path: 'test-results/chaldea-module-dark.png', fullPage: true });
  await expect(frame.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('local Chaldea module loads at host startup and survives tab changes', async ({ page }) => {
  let requests = 0;
  await page.route('**/chaldea/index.html', (route) => {
    requests++;
    return route.fulfill({
      contentType: 'text/html',
      body: '<html data-fgaa="true"><body><input aria-label="模块状态" /></body></html>',
    });
  });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await expect(page.locator('iframe[title="Chaldea"]')).toBeAttached();
  expect(requests).toBeGreaterThan(0);
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  const frame = page.frameLocator('iframe[title="Chaldea"]');
  await frame.getByLabel('模块状态').fill('保留原模块状态');
  const loaded = requests;
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  await expect(frame.getByLabel('模块状态')).toHaveValue('保留原模块状态');
  expect(requests).toBe(loaded);
});

test('missing module rejects SPA fallback and can retry', async ({ page }) => {
  let available = false;
  await page.route('**/chaldea/index.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: available
        ? '<html data-fgaa="true"><body>local module</body></html>'
        : '<html><body>MXU fallback</body></html>',
    }),
  );
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  await expect(
    page.getByText('未找到 Chaldea 模块，请安装完整应用。', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  available = true;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.frameLocator('iframe').getByText('local module')).toBeVisible();
});
