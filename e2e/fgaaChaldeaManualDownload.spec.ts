import { test, expect, type Route } from '@playwright/test';

test.use({ hasTouch: true, ...(process.env.FGAA_TEST_PROXY ? {
  proxy: { server: process.env.FGAA_TEST_PROXY, bypass: '127.0.0.1,localhost' },
} : {}) });

test('manual Chaldea download stays pending and permits cancel, source switch and skip', async ({ page, context }) => {
  test.skip(process.env.FGAA_CHALDEA_DOWNLOAD !== '1', 'Requires real dataset and built module');
  test.setTimeout(240000);
  page.on('pageerror', error => console.log('Module error:', String(error)));
  page.on('console', message => { if (message.type() === 'error') console.log('Module console:', message.text()); });
  page.on('request', request => { if (request.url().includes('version.json')) console.log('Version request:', request.url()); });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  const frame = page.frameLocator('iframe[title="Chaldea"]');
  await expect(frame.locator('flt-glass-pane')).toBeAttached({ timeout: 60000 });
  const semantics = frame.locator('flt-semantics-placeholder');
  if (await semantics.count()) await semantics.click({ force: true });
  await expect(frame.getByRole('button', { name: '从者', exact: true })).toBeVisible({ timeout: 180000 });
  const onboardingSkip = page.locator('.mxu-onboarding-skip');
  if (await onboardingSkip.count()) await onboardingSkip.click();
  const held: Route[] = [];
  await page.route('**/version.json*', async route => {
    if (['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname)) return route.continue();
    held.push(route); // Leave the actual Dio request pending until user action cancels it.
  });
  const cdp = await context.newCDPSession(page);
  try {
    // Pull down the actual catalog list, not a test-only bridge into the loader.
    const bounds = (await frame.getByText(/No\.\d+ /).first().boundingBox())!;
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    const viewport = (await page.locator('iframe[title="Chaldea"]').boundingBox())!;
    const distance = Math.min(420, viewport.y + viewport.height - y - 20);
    // Exercise the normal canvas touch surface, separate from Flutter's
    // accessibility scroll proxy; restore semantics before checking the controls.
    await frame.locator('body').evaluate(body => {
      const style = body.ownerDocument.createElement('style');
      style.id = 'test-canvas-touch';
      style.textContent = 'flt-semantics-host, flt-semantics-host * { pointer-events: none !important; }';
      body.appendChild(style);
    });
    const touch = (position: number) => [{ x, y: position, id: 0 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touch(y) });
    for (let i = 1; i <= 12; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touch(y + i * distance / 12) });
      await page.waitForTimeout(25);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await frame.locator('#test-canvas-touch').evaluate(element => element.remove());
    await expect.poll(() => held.length, { timeout: 20000 }).toBe(1);
    await expect(frame.getByRole('button', { name: '取消', exact: true })).toBeEnabled();
    await page.waitForTimeout(35000); // Beyond the old receive timeout; a retry would create another request.
    expect(held).toHaveLength(1);
    await expect(frame.getByRole('button', { name: '取消', exact: true })).toBeEnabled();
    await frame.getByRole('button', { name: '取消', exact: true }).click();
    await expect(frame.getByRole('button', { name: '取消', exact: true })).toBeDisabled();
    await frame.getByRole('button', { name: '刷新', exact: true }).click();
    await expect.poll(() => held.length).toBe(2);
    await frame.getByRole('button', { name: '下载源', exact: true }).click();
    const oldHost = new URL(held[1].request().url()).hostname;
    const newSource = oldHost === 'data-cn.chaldea.center' ? 'https://data.chaldea.center' : 'https://data-cn.chaldea.center';
    await frame.getByText(newSource, { exact: true }).click();
    await expect.poll(() => held.length).toBe(3);
    expect(new URL(held[2].request().url()).origin).toBe(newSource);
    await frame.getByRole('button', { name: '跳过', exact: true }).click();
    await expect(frame.getByRole('button', { name: '取消', exact: true })).toHaveCount(0);
    await expect(frame.getByRole('button', { name: '从者', exact: true })).toBeVisible();
    console.log('Manual download pending/cancel/source/skip:', held.map(route => route.request().url()));
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    await page.getByRole('navigation', { name: '设置' }).getByRole('button', { name: 'Chaldea', exact: true }).click();
    await page.getByLabel('游戏数据镜像', { exact: true }).setChecked(oldHost === 'data-cn.chaldea.center');
    await page.getByRole('button', { name: '保存 Chaldea 设置', exact: true }).click();
    await expect(page.getByText('已保存到 Chaldea', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  } finally {
    await page.screenshot({ path: 'test-results/chaldea-manual-download.png', fullPage: true });
    console.log('Chaldea UI:', await frame.locator('body').innerText());
    for (const route of held) await route.abort().catch(() => {});
    await cdp.detach();
  }
});
