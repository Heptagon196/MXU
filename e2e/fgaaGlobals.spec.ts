import { test, expect } from '@playwright/test';

test('FGA global settings save, reload and reject invalid numeric values', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await page.getByLabel('技能等待（毫秒）', { exact: true }).fill('750');
  await page.locator('#fgaa-page-settings').getByRole('button', { name: '高级', exact: true }).click();
  await page.locator('#fgaa-page-settings').getByRole('button', { name: 'FGA', exact: true }).last().click();
  await page.getByLabel('跳过剧情', { exact: true }).check();
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存');
  await page.reload();
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await expect(page.getByLabel('跳过剧情', { exact: true })).toBeChecked();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await expect(page.getByLabel('技能等待（毫秒）', { exact: true })).toHaveValue('750');
  await page.getByRole('button', { name: '识别与匹配', exact: true }).click();
  await page.getByLabel('图像匹配相似度（%）', { exact: true }).fill('101');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values.min_similarity,
    ),
  ).toBe(80);
  await page.getByLabel('图像匹配相似度（%）', { exact: true }).fill('80');
  await page.screenshot({ path: 'test-results/fgaa-global-settings.png', fullPage: true });
});

test('storage failure keeps edits visible and reports failure', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'fgaa.global-settings.v1') throw new Error('Storage full');
      return original.call(this, key, value);
    };
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await page.getByLabel('技能等待（毫秒）', { exact: true }).fill('900');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.getByRole('status')).toHaveText('保存失败，请检查数值或存储空间。');
  await expect(page.getByLabel('技能等待（毫秒）', { exact: true })).toHaveValue('900');
});

test('fine tune navigation preserves drafts across groups and subviews on mobile viewport', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.locator('#settings-cat-fgaa-fga').click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  await page.getByRole('button', { name: '识别与匹配', exact: true }).click();
  const similarity = page.getByLabel('图像匹配相似度（%）', { exact: true });
  await similarity.fill('101');
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  const delay = page.getByLabel('技能等待（毫秒）', { exact: true });
  await delay.fill('950');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.getByRole('status')).toHaveText('保存失败，请检查数值或存储空间。');
  await page.getByRole('button', { name: '识别与匹配', exact: true }).click();
  await similarity.fill('90');
  await page.locator('#fgaa-page-settings').getByRole('button', { name: '高级', exact: true }).click();
  await page.locator('#fgaa-page-settings').getByRole('button', { name: 'FGA', exact: true }).click();
  await page.getByLabel('跳过剧情', { exact: true }).check();
  await page.getByRole('button', { name: '保存全局设置' }).click();
  const values = await page.evaluate(
    () => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values,
  );
  expect(values).toMatchObject({ skill_delay: 950, min_similarity: 90, story_skip: true });
  await page.screenshot({ path: 'test-results/fgaa-global-battle-mobile.png', fullPage: true });
});

test('fine tune sliders and resets preserve other settings and imported custom values', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'fgaa.global-settings.v1',
      JSON.stringify({
        version: 1,
        values: {
          skill_delay: 2025,
          click_duration: 75,
          story_skip: true,
          debug_mode: true,
        },
      }),
    );
  });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  const delay = page.getByLabel('技能等待（毫秒）', { exact: true });
  await expect(delay).toHaveValue('2025');
  await expect(
    page.getByText('当前为自定义数值，保留原值；调整滑条后使用滑条范围与步长。', { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values.skill_delay,
    ),
  ).toBe(2025);
  const slider = page.getByRole('slider', { name: '技能等待（毫秒）：滑条', exact: true });
  await slider.focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect(delay).toHaveValue('100');
  const info = page.getByRole('button', { name: '技能等待（毫秒）：说明与重置', exact: true });
  await info.click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(info).toBeFocused();
  await expect(delay).toHaveValue('100');
  await info.click();
  await page.getByRole('button', { name: '恢复默认值', exact: true }).click();
  await expect(delay).toHaveValue('500');
  await page.getByRole('button', { name: '点击', exact: true }).click();
  const duration = page.locator('input[name="click_duration"]');
  await expect(duration).toHaveValue('75');
  await page.getByRole('button', { name: '重置全部微调设置', exact: true }).click();
  await expect(duration).toHaveValue('50');
  await page.getByRole('button', { name: '保存全局设置', exact: true }).click();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values),
  ).toMatchObject({ skill_delay: 500, click_duration: 50, story_skip: true, debug_mode: true });
  await page.screenshot({ path: 'test-results/fgaa-fine-tune-sliders.png', fullPage: true });
});

test('inventory full auto-handling settings persist cleanly without horizontal overflow on mobile and desktop', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.locator('#settings-cat-fgaa-fga').click();

  const servantSelect = page.getByLabel('满从者时的操作', { exact: true });
  const ceSelect = page.getByLabel('满礼装时的操作', { exact: true });
  const bondCeSwitch = page.getByLabel('自动将 4★ 羁绊礼装存入灵基保管室', { exact: true });

  await servantSelect.scrollIntoViewIfNeeded();
  await expect(servantSelect).toHaveValue('stop');
  await expect(ceSelect).toHaveValue('stop');
  await expect(bondCeSwitch).toBeChecked();

  await servantSelect.selectOption('archive_then_burn');
  await ceSelect.selectOption('burn');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.getByRole('status')).toHaveText('已保存');

  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(1);
  await page.screenshot({ path: 'test-results/fgaa-inventory-settings-mobile.png', fullPage: false });

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.reload();
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await expect(page.getByLabel('满从者时的操作', { exact: true })).toHaveValue('archive_then_burn');
  await expect(page.getByLabel('满礼装时的操作', { exact: true })).toHaveValue('burn');
  await expect(page.getByLabel('自动将 4★ 羁绊礼装存入灵基保管室', { exact: true })).toBeChecked();
  await page.getByLabel('满从者时的操作', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/fgaa-inventory-settings-desktop.png', fullPage: false });
});
