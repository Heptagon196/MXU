import { test, expect } from '@playwright/test';

test('bundled notices are searchable and readable in narrow settings without network access', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/^https?:\/\//, route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await page.getByRole('button', { name: '关于', exact: true }).click();
  await page.getByRole('button', { name: '开源组件声明', exact: true }).click();
  const notices = page.getByRole('region', { name: '开源组件声明', exact: true });
  const search = notices.getByRole('textbox', { name: '搜索组件名称或版本' });
  await expect(search).toBeVisible();
  await search.fill('FGA');
  await notices.locator('summary').filter({ hasText: /^FGA / }).click();
  await expect(notices.locator('pre')).toContainText('MIT License');
  expect(await notices.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
    true,
  );
  await page.screenshot({ path: 'test-results/fgaa-notices-narrow.png' });
  await search.fill('react 19.');
  await notices
    .locator('summary')
    .filter({ hasText: /^react 19\./ })
    .click();
  await expect(notices.locator('details[open] pre')).toContainText('MIT License');
  await search.fill('Rust / serde ');
  await notices.locator('summary').filter({ hasText: /^Rust \/ serde / }).click();
  await expect(notices.locator('details[open]')).toContainText('Permission is hereby granted');
  expect(await notices.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await search.fill('not-a-component');
  await expect(notices).toContainText('没有匹配的组件');
});

test('missing catalog can be retried without reloading the settings', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  let attempts = 0;
  await page.route('**/notices/catalog.json', (route) => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 404 }) : route.continue();
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await page.getByRole('button', { name: '关于', exact: true }).click();
  await page.getByRole('button', { name: '开源组件声明', exact: true }).click();
  const notices = page.getByRole('region', { name: '开源组件声明', exact: true });
  await expect(notices.getByRole('alert')).toContainText('无法读取组件声明');
  await notices.getByRole('button', { name: '重试', exact: true }).click();
  await expect(notices.getByRole('textbox')).toBeVisible();
  expect(attempts).toBe(2);
});
