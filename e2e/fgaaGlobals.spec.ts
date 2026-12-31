import { test, expect, type Page } from '@playwright/test';

async function expandFineTuneCustomParams(page: Page) {
  await expect(page.getByTestId('fine-tune-presets')).toBeVisible();
  const toggle = page
    .getByTestId('fine-tune-custom-params-card')
    .getByRole('button', { name: /自定义精细参数/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('button', { name: '操作与等待', exact: true })).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

test('FGA global settings save, reload and reject invalid numeric values', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: /^高级/ }).click();
  await page.getByRole('button', { name: /^微调/ }).click();
  await expect(page.getByTestId('fine-tune-preset-standard')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expandFineTuneCustomParams(page);
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await expect(page.getByLabel('技能等待（毫秒）', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('回合前等待（毫秒）', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('选卡前等待（毫秒）', { exact: true })).toHaveCount(0);
  await page.getByLabel('等待时间倍率（%）', { exact: true }).fill('125');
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
  await expandFineTuneCustomParams(page);
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await expect(page.getByLabel('等待时间倍率（%）', { exact: true })).toHaveValue('125');
  await page.getByRole('button', { name: '识别与匹配', exact: true }).click();
  await expect(page.getByLabel('满破匹配相似度（%）', { exact: true })).toHaveCount(0);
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
  await expandFineTuneCustomParams(page);
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  await page.getByLabel('等待时间倍率（%）', { exact: true }).fill('140');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.locator('span[role="status"]')).toHaveText('保存失败，请检查数值或存储空间。');
  await expect(page.getByLabel('等待时间倍率（%）', { exact: true })).toHaveValue('140');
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
  await expandFineTuneCustomParams(page);
  await page.getByRole('button', { name: '识别与匹配', exact: true }).click();
  const similarity = page.getByLabel('图像匹配相似度（%）', { exact: true });
  await similarity.fill('101');
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  const multiplier = page.getByLabel('等待时间倍率（%）', { exact: true });
  await multiplier.fill('135');
  await page.getByRole('button', { name: '保存全局设置' }).click();
  await expect(page.locator('span[role="status"]')).toHaveText('保存失败，请检查数值或存储空间。');
  await page.getByRole('button', { name: '识别与匹配', exact: true }).click();
  await similarity.fill('90');
  await page.locator('#fgaa-page-settings').getByRole('button', { name: '高级', exact: true }).click();
  await page.locator('#fgaa-page-settings').getByRole('button', { name: 'FGA', exact: true }).click();
  await page.getByLabel('跳过剧情', { exact: true }).check();
  await page.getByRole('button', { name: '保存全局设置' }).click();
  const values = await page.evaluate(
    () => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values,
  );
  expect(values).toMatchObject({ wait_multiplier: 135, min_similarity: 90, story_skip: true });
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
          wait_multiplier: 255,
          click_duration: 75,
          mlb_similarity: 55,
          skill_delay: 1650,
          wait_before_turn: 900,
          wait_before_cards: 5500,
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
  await expect(page.getByTestId('fine-tune-presets')).toContainText('当前为自定义参数组合');
  await expandFineTuneCustomParams(page);
  await page.getByRole('button', { name: '操作与等待', exact: true }).click();
  const multiplier = page.getByLabel('等待时间倍率（%）', { exact: true });
  await expect(multiplier).toHaveValue('255');
  await expect(
    page.getByText('当前为自定义数值，保留原值；调整滑条后使用滑条范围与步长。', { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values.wait_multiplier,
    ),
  ).toBe(255);
  const slider = page.getByRole('slider', { name: '等待时间倍率（%）：滑条', exact: true });
  await slider.focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect(multiplier).toHaveValue('55');
  const waitField = page.getByTestId('fine-tune-field-wait_multiplier');
  await expect(waitField).toContainText('默认值：100%');
  await expect(waitField).toContainText('按比例调整所有等待与延迟');
  const resetWaitBtn = page.getByRole('button', {
    name: '恢复 等待时间倍率（%） 为默认值',
    exact: true,
  });
  await expect(resetWaitBtn).toBeEnabled();
  await resetWaitBtn.click();
  await expect(multiplier).toHaveValue('100');
  await expect(resetWaitBtn).toBeDisabled();
  await page.getByRole('button', { name: '点击', exact: true }).click();
  const duration = page.locator('input[name="click_duration"]');
  await expect(duration).toHaveValue('75');
  await page.getByTestId('fine-tune-preset-fast').click();
  await expect(page.getByTestId('fine-tune-preset-fast')).toHaveAttribute('aria-pressed', 'true');
  await expect(duration).toHaveValue('35');
  await page.getByRole('button', { name: '重置全部微调设置', exact: true }).click();
  await expect(duration).toHaveValue('50');
  await expect(page.getByTestId('fine-tune-preset-standard')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('button', { name: '保存全局设置', exact: true }).click();
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('fgaa.global-settings.v1')!).values),
  ).toMatchObject({
    wait_multiplier: 100,
    click_duration: 50,
    mlb_similarity: 70,
    skill_delay: 1000,
    wait_before_turn: 500,
    wait_before_cards: 4000,
    story_skip: true,
    debug_mode: true,
  });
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

  const expandServerScope = page.getByTestId('global-settings-expand-server-scope');
  await expect(expandServerScope).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('global-settings-server-tabs')).toHaveCount(0);
  await expect(
    page.getByTestId('more-battle-preferences-card').getByRole('button', { name: /更多战斗偏好/ }),
  ).toHaveAttribute('aria-expanded', 'false');

  const servantSelect = page.getByLabel('满从者时的操作', { exact: true });
  const ceSelect = page.getByLabel('满礼装时的操作', { exact: true });
  const bondCeSwitch = page.getByLabel('自动将 4★ 羁绊礼装存入灵基保管室', { exact: true });

  await servantSelect.scrollIntoViewIfNeeded();
  await expect(servantSelect).toHaveValue('stop');
  await expect(ceSelect).toHaveValue('stop');
  // S-P1-1: 4★ bond CE archive toggle is conditionally disclosed only when CE auto-handling is active
  await expect(bondCeSwitch).toHaveCount(0);

  await servantSelect.selectOption('archive_then_burn');
  await ceSelect.selectOption('burn');
  await expect(bondCeSwitch).toBeVisible();
  await expect(bondCeSwitch).toBeChecked();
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

test('battle trace debug log stats and one-click clear flow work with confirm dialog on desktop and mobile', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(window, 'isTauri', { value: true, configurable: true });
    let stats = {
      traceFileCount: 3,
      screenshotCount: 12,
      totalBytes: 2 * 1024 * 1024 + 512 * 1024,
      directory: 'C:\\FGAA\\data\\fga\\logs\\battle-trace',
    };
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        invoke: async (command: string) => {
          if (command === 'fgaa_get_battle_trace_stats') return { ...stats };
          if (command === 'fgaa_clear_battle_trace_logs') {
            const freed = {
              deletedFiles: stats.traceFileCount + stats.screenshotCount,
              freedBytes: stats.totalBytes,
            };
            stats = { ...stats, traceFileCount: 0, screenshotCount: 0, totalBytes: 0 };
            return freed;
          }
          if (command === 'fgaa_read_document') return null;
          if (command === 'fgaa_save_document') return null;
          return null;
        },
      },
    });
  });
  await page.getByRole('button', { name: /^高级/ }).click();

  await expect(page.getByTestId('battle-trace-log-control')).toBeVisible();
  await expect(page.getByTestId('battle-trace-stats')).toContainText('日志文件 3 个');
  await expect(page.getByTestId('battle-trace-stats')).toContainText('截图 12 张');
  await expect(page.getByTestId('battle-trace-stats')).toContainText('2.5 MB');
  const retention = page.getByText(/新版截图.*日志和旧版截图/);
  for (const dark of [false, true]) {
    await page.evaluate((value) => document.documentElement.classList.toggle('dark', value), dark);
    for (const [width, height] of [[1280, 720], [390, 844], [844, 390]]) {
      await page.setViewportSize({ width, height });
      await expect(retention).toContainText('384 MiB');
      await retention.scrollIntoViewIfNeeded();
      await expect(retention).toBeInViewport();
      expect(await retention.evaluate((el) => {
        let verticalScrollers = 0;
        for (let node: HTMLElement | null = el as HTMLElement; node; node = node.parentElement) {
          if (node.scrollWidth > node.clientWidth + 1) return false;
          if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
            verticalScrollers++;
          }
        }
        return verticalScrollers <= 1;
      })).toBe(true);
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });

  const clearBtn = page.getByTestId('battle-trace-clear-btn');
  await expect(clearBtn).toBeEnabled();
  await clearBtn.click();

  const dialog = page.getByRole('dialog', { name: '清理战斗追踪与调试日志' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '确认清理', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // S-P2-4: 0 B while debug_mode is off collapses to a compact single-line hint
  await expect(page.getByTestId('battle-trace-compact-row')).toBeVisible();
  await expect(page.getByTestId('battle-trace-compact-hint')).toContainText('未开启调试');
  await expect(page.getByTestId('battle-trace-compact-hint')).toContainText('0 B');
  await expect(page.getByTestId('battle-trace-log-control')).toHaveCount(0);

  // Enabling debug_mode reveals full trace controls with 0 B state and disabled Clear button
  await page.getByLabel('调试模式', { exact: true }).check();
  await expect(page.getByTestId('battle-trace-stats')).toContainText('0 B');
  await expect(clearBtn).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  const refreshBox = await page.getByTestId('battle-trace-refresh-btn').boundingBox();
  const clearBox = await clearBtn.boundingBox();
  expect(refreshBox?.height ?? 0).toBeGreaterThanOrEqual(40);
  expect(clearBox?.height ?? 0).toBeGreaterThanOrEqual(40);

  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(1);
});

test('battle trace log retry button meets 40px touch target and ignores stale async stats responses', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.locator('#settings-cat-fgaa-fga').click();

  await page.evaluate(() => {
    Object.defineProperty(window, 'isTauri', { value: true, configurable: true });
    let callCount = 0;
    let resolveSlowRefresh: ((value: unknown) => void) | null = null;
    (window as unknown as Record<string, unknown>).__resolveSlowBattleTraceStats = () => {
      resolveSlowRefresh?.({
        traceFileCount: 99,
        screenshotCount: 99,
        totalBytes: 99 * 1024 * 1024,
        directory: 'C:\\FGAA\\data\\fga\\logs\\battle-trace',
      });
    };
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        invoke: async (command: string) => {
          if (command === 'fgaa_get_battle_trace_stats') {
            callCount += 1;
            if (callCount === 1) {
              throw new Error('simulated read failure');
            }
            if (callCount === 2) {
              return {
                traceFileCount: 2,
                screenshotCount: 4,
                totalBytes: 4096,
                directory: 'C:\\FGAA\\data\\fga\\logs\\battle-trace',
              };
            }
            if (callCount === 3) {
              return new Promise((resolve) => {
                resolveSlowRefresh = resolve;
              });
            }
            return {
              traceFileCount: 0,
              screenshotCount: 0,
              totalBytes: 0,
              directory: 'C:\\FGAA\\data\\fga\\logs\\battle-trace',
            };
          }
          if (command === 'fgaa_clear_battle_trace_logs') {
            return { deletedFiles: 6, freedBytes: 4096 };
          }
          return null;
        },
      },
    });
  });

  await page.getByRole('button', { name: /^高级/ }).click();

  // First call fails -> Retry button renders with >= 40px touch height.
  const retryBtn = page.getByTestId('battle-trace-retry-btn');
  await expect(retryBtn).toBeVisible();
  const retryBox = await retryBtn.boundingBox();
  expect(retryBox?.height ?? 0).toBeGreaterThanOrEqual(40);

  // Clicking Retry loads stats cleanly.
  await retryBtn.click();
  await expect(page.getByTestId('battle-trace-stats')).toContainText('日志文件 2 个');

  // Trigger a slow refresh (#3) that stays pending, then verify a newer refresh (#4) wins
  // even when #3 resolves later with stale non-zero stats.
  await page.getByTestId('battle-trace-refresh-btn').click();
  // Wait briefly for call #3 to enter pending state, then re-navigate or trigger refresh isn't clickable while loading;
  // instead simulate unmount/remount or validate that clearing/remount discards stale #3.
  await page.locator('#fgaa-page-settings').getByRole('button', { name: 'FGA', exact: true }).click();
  await page.getByRole('button', { name: /^高级/ }).click();
  // S-P2-4: 0 B with debug_mode off renders the compact single-line hint
  await expect(page.getByTestId('battle-trace-compact-hint')).toContainText('0 B');
  await expect(page.getByTestId('battle-trace-stats')).toHaveCount(0);

  // Now resolve the earlier slow request (#3) and confirm it does NOT overwrite the newer 0 B result.
  await page.evaluate(() => {
    (window as unknown as { __resolveSlowBattleTraceStats?: () => void }).__resolveSlowBattleTraceStats?.();
  });
  await page.waitForTimeout(100);
  await expect(page.getByTestId('battle-trace-compact-hint')).toContainText('0 B');
  await expect(page.getByTestId('battle-trace-stats')).toHaveCount(0);
});
