import { test, expect } from '@playwright/test';

// Explicitly opt in: this exercises the real public dataset service, not fixtures.
test.use(
  process.env.FGAA_TEST_PROXY
    ? {
        proxy: { server: process.env.FGAA_TEST_PROXY, bypass: '127.0.0.1,localhost' },
      }
    : {},
);

test('embedded Chaldea starts data loading with the host and opens four catalog roots without onboarding', async ({ page }) => {
  test.skip(
    process.env.FGAA_CHALDEA_DOWNLOAD !== '1',
    'Requires network and a built Chaldea module',
  );
  test.setTimeout(240000);
  const failures: string[] = [];
  let downloads = 0;
  let versionChecks = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/version.json')) versionChecks++;
  });
  page.on('requestfailed', (request) => {
    if (!['127.0.0.1', 'localhost'].includes(new URL(request.url()).hostname))
      failures.push(`${request.url()}: ${request.failure()?.errorText}`);
  });
  page.on('response', (response) => {
    if (['127.0.0.1', 'localhost'].includes(new URL(response.url()).hostname)) return;
    if (response.status() >= 400) failures.push(`${response.url()}: HTTP ${response.status()}`);
    else {
      downloads++;
      if (downloads % 20 === 0) console.log(`Chaldea external responses completed: ${downloads}`);
    }
  });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  // The module must initialize while the user is still on Automation.
  await expect(page.locator('iframe[title="Chaldea"]')).toBeAttached({ timeout: 60000 });
  await expect.poll(() => versionChecks, { timeout: 60000 }).toBeGreaterThan(0);
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  const frame = page.frameLocator('iframe[title="Chaldea"]');
  await expect(frame.locator('flt-glass-pane')).toBeAttached({ timeout: 60000 });
  const semantics = frame.locator('flt-semantics-placeholder');
  if (await semantics.count()) await semantics.press('Enter');
  await expect(frame.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
  try {
    const servants = frame.getByRole('button', { name: '从者', exact: true });
    await expect(servants).toBeVisible({ timeout: 180000 });
    await page.screenshot({ path: 'test-results/chaldea-downloaded.png', fullPage: true });
    for (const name of ['概念礼装', '素材', '魔术礼装', '从者']) {
      const category = frame.getByRole('button', { name, exact: true });
      await category.click();
      await expect(category).toBeVisible();
    }
    // Check the rendered catalog's real image requests, not only persistence
    // of the mirror flag. Web CachedImage used to bypass this setting.
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    await page.getByRole('navigation', { name: '设置' })
      .getByRole('button', { name: 'Chaldea', exact: true }).click();
    const imageMirror = page.getByLabel('Atlas 图片资源镜像', { exact: true });
    await expect(imageMirror).toBeVisible();
    const originalImageMirror = await imageMirror.isChecked();
    const mirroredImage = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.hostname === 'static.atlas.chaldea.center'
        && url.pathname.endsWith('.png') && response.status() === 200;
    }, { timeout: 60000 });
    await imageMirror.setChecked(true);
    await page.getByRole('button', { name: '保存 Chaldea 设置', exact: true }).click();
    await expect(page.getByText('已保存到 Chaldea', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
    const imageResponse = await mirroredImage;
    expect((await imageResponse.body()).byteLength).toBeGreaterThan(0);
    console.log('Chaldea mirrored image:', imageResponse.url());
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    await imageMirror.setChecked(originalImageMirror);
    await page.getByRole('button', { name: '保存 Chaldea 设置', exact: true }).click();
    await expect(page.getByText('已保存到 Chaldea', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
    await frame.getByRole('button', { name: '战斗模拟', exact: true }).click();
    await expect(frame.getByText('编队配置', { exact: true }).first()).toBeVisible();
    await expect(frame.getByRole('button', { name: '开始', exact: true })).toBeDisabled();
    await expect(frame.getByText('未选择关卡', { exact: true }).first()).toBeVisible();
    await page.screenshot({ path: 'test-results/chaldea-simulation-entry.png', fullPage: true });
    await frame.getByRole('button', { name: '从者', exact: true }).click();
    await expect(frame.getByText('/index.html Why you got here?', { exact: true })).toHaveCount(0);
    await expect(frame.getByText('404', { exact: true })).toHaveCount(0);
    await page.waitForTimeout(3000); // Allow dynamically requested CanvasKit fallback fonts to render.
    await page.screenshot({ path: 'test-results/chaldea-home.png', fullPage: true });
  } finally {
    console.log('Chaldea download:', { downloads, failures });
    console.log('Chaldea page:', await frame.locator('body').innerText());
    await page.screenshot({ path: 'test-results/chaldea-download-result.png', fullPage: true });
  }
});
