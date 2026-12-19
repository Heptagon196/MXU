import { test, expect } from '@playwright/test';

test.use(process.env.FGAA_TEST_PROXY ? {
  proxy: { server: process.env.FGAA_TEST_PROXY, bypass: '127.0.0.1,localhost' },
} : {});

test('slow Chaldea downloads remain user controlled', async ({ page }) => {
  page.on('pageerror', error => console.log('Page error:', error.message));
  test.setTimeout(120000);
  const requests: string[] = [];
  let aborted = 0;
  page.on('requestfailed', request => {
    if (request.url().includes('/version.json')) aborted++;
  });
  // Hold the real bootstrap request past its former 30-second deadline.
  await page.route('https://data*.chaldea.center/version.json*', route => {
    requests.push(route.request().url());
  });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await expect.poll(() => requests.length, { timeout: 60000 }).toBe(1);
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  const frame = page.frameLocator('iframe[title="Chaldea"]');
  await frame.locator('flt-semantics-placeholder').press('Enter');
  const cancel = frame.getByRole('button', { name: '取消', exact: true });
  try { await expect(cancel).toBeEnabled({ timeout: 30000 }); }
  catch (error) {
    console.log('Page:', await frame.locator('body').innerText());
    await page.screenshot({ path: '../../.cache/download-controls-failed.png' });
    throw error;
  }
  await page.waitForTimeout(32000);
  expect(aborted).toBe(0);
  expect(requests).toHaveLength(1);
  await expect(cancel).toBeEnabled();
  await cancel.click();
  await expect(cancel).toBeDisabled();
  await expect(frame.getByText('已取消下载。', { exact: true })).toBeVisible();
  await frame.getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  await frame.getByRole('button', { name: '下载源', exact: true }).click();
  const firstHost = new URL(requests[0]).origin;
  const options = frame.getByRole('dialog').getByRole('button');
  const labels = await options.allTextContents();
  const next = labels.find(label => label.includes('https://') && !label.includes(firstHost));
  expect(next).toBeTruthy();
  await options.filter({ hasText: next! }).click();
  await expect.poll(() => requests.length).toBe(3);
  expect(new URL(requests[2]).origin).not.toBe(firstHost);
  await frame.getByRole('button', { name: '跳过', exact: true }).click();
  await expect(cancel).toHaveCount(0);
  await expect(frame.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
});
