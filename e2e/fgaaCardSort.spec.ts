import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('short imported flags inherit the final wave without changing earlier waves on edit', async ({ page }) => {
  await page.route('**/chaldea/index.html', route => route.fulfill({ status: 404 }));
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const original = {
    autoskill_name: '继承波次选卡',
    card_priority: Array(3).fill('WB,WA,WQ,B,A,Q,RB,RA,RQ').join('\n'),
    auto_skill_brave_chains: 'WithNP',
    auto_skill_rearrange_cards: 'T',
  };
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'inherited.fga', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(original)),
  });
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await page.getByRole('button', { name: '指令卡设置', exact: true }).click();
  await page.getByRole('button', { name: '波次 2', exact: true }).click();
  await expect(page.getByLabel('同从者三连（Brave Chain）', { exact: true })).toHaveValue('WithNP');
  await expect(page.getByLabel(/^指令卡重排/)).toBeChecked();
  await page.getByRole('button', { name: '返回', exact: true }).click();
  async function exported() {
    await page.getByTestId('battle-library-detail-more-btn').click();
    const pending = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
    return JSON.parse(await readFile((await (await pending).path())!, 'utf8'));
  }
  expect(await exported()).toMatchObject(original); // Viewing must not normalize imported data.
  await page.getByRole('button', { name: '指令卡设置', exact: true }).click();
  await page.getByRole('button', { name: '波次 3', exact: true }).click();
  await page.getByLabel('同从者三连（Brave Chain）', { exact: true }).selectOption('Avoid');
  await page.getByLabel(/^指令卡重排/).uncheck();
  await page.getByRole('button', { name: '波次 2', exact: true }).click();
  await expect(page.getByLabel('同从者三连（Brave Chain）', { exact: true })).toHaveValue('WithNP');
  await expect(page.getByLabel(/^指令卡重排/)).toBeChecked();
  await page.getByRole('button', { name: '返回', exact: true }).click();
  expect(await exported()).toMatchObject({
    auto_skill_brave_chains: 'WithNP,WithNP,Avoid', auto_skill_rearrange_cards: 'T,T,F',
  });
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('已保存');
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await page.getByRole('button', { name: '指令卡设置', exact: true }).click();
  await page.getByRole('button', { name: '波次 3', exact: true }).click();
  await expect(page.getByLabel('同从者三连（Brave Chain）', { exact: true })).toHaveValue('Avoid');
  await expect(page.getByLabel(/^指令卡重排/)).not.toBeChecked();
});

test.describe('touch priority editing', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('long press drag persists after save and reopen', async ({ page, context }) => {
    await page.route('**/chaldea/index.html', route => route.fulfill({ status: 404 }));
    await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
    await page.goto('/');
    await page.getByRole('tab', { name: '战斗配置', exact: true }).tap();
    await page.getByRole('button', { name: '新建配置', exact: true }).tap();
    await page.getByTestId('advanced-battle-strategy-toggle').tap();
    await page.getByRole('button', { name: '指令卡设置', exact: true }).tap();
    const cards = page.getByRole('group', { name: '指令卡优先级', exact: true });
    const source = cards.getByRole('button', { name: '克制 Arts', exact: true });
    const target = cards.getByRole('button', { name: '克制 Buster', exact: true });
    await source.scrollIntoViewIfNeeded();
    const from = (await source.boundingBox())!;
    const to = (await target.boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const point = (x: number, y: number) => [{ x, y, id: 0, radiusX: 8, radiusY: 8, force: 1 }];
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: point(from.x + from.width / 2, from.y + from.height / 2),
    });
    // Match the real TouchSensor's hold-to-drag gesture, rather than mouse events.
    await page.waitForTimeout(230);
    for (let step = 1; step <= 8; step++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(
        from.x + from.width / 2 + (to.x - from.x) * step / 8,
        from.y + from.height / 2 + (to.y - from.y) * step / 8,
      ) });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(cards.locator('.fga-priority-token').first()).toHaveAttribute('data-priority-token', 'WA');
    await expect(cards.locator('.fga-priority-token').first()).toHaveText('克·蓝');
    // dnd-kit suppresses post-drag synthetic clicks for 50 ms on the document.
    await page.waitForTimeout(80);
    await page.getByRole('button', { name: '返回', exact: true }).tap();
    await expect(page.getByRole('dialog', { name: '指令卡设置', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '保存配置库', exact: true }).tap();
    await expect(page.getByRole('status')).toHaveText('已保存');
    await page.reload();
    await page.getByRole('tab', { name: '战斗配置', exact: true }).tap();
    await page.getByTestId('advanced-battle-strategy-toggle').tap();
    await page.getByRole('button', { name: '指令卡设置', exact: true }).tap();
    await expect(cards.locator('.fga-priority-token').first()).toHaveAttribute('data-priority-token', 'WA');
    await expect(cards.locator('.fga-priority-token').first()).toHaveText('克·蓝');
    await cdp.detach();
  });
});

test('card priority supports pointer drag and keyboard reorder without losing other waves', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'priority.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '拖拽排序',
        card_priority: 'WB,WA,WQ,B,A,Q,RB,RA,RQ\nRQ,RA,RB,Q,A,B,WQ,WA,WB',
      }),
    ),
  });
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await page.getByRole('button', { name: '指令卡设置', exact: true }).click();
  const cards = page.getByRole('group', { name: '指令卡优先级', exact: true });
  const from = await cards.getByRole('button', { name: '克制 Arts', exact: true }).boundingBox();
  const to = await cards.getByRole('button', { name: '克制 Buster', exact: true }).boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(cards.locator('.fga-priority-token').first()).toHaveAttribute('data-priority-token', 'WA');
  await expect(cards.locator('.fga-priority-token').first()).toHaveText('克·蓝');
  const first = cards.getByRole('button', { name: '克制 Arts', exact: true });
  await first.press('ArrowRight');
  await expect(first).toBeFocused();
  await expect(cards.locator('.fga-priority-token').first()).toHaveAttribute('data-priority-token', 'WB');
  await expect(cards.locator('.fga-priority-token').first()).toHaveText('克·红');
  await first.press('ArrowLeft');
  await page.getByRole('button', { name: '波次 2', exact: true }).press('Enter');
  await expect(cards.locator('.fga-priority-token').first()).toHaveAttribute('data-priority-token', 'RQ');
  await expect(cards.locator('.fga-priority-token').first()).toHaveText('抗·绿');
  await page.setViewportSize({ width: 390, height: 844 });
  await cards.scrollIntoViewIfNeeded();
  for (const token of await cards.locator('.fga-priority-token').all()) {
    await expect.poll(async () => (await token.boundingBox())!.x).toBeGreaterThanOrEqual(0);
    await expect
      .poll(async () => {
        const box = (await token.boundingBox())!;
        return box.x + box.width;
      })
      .toBeLessThanOrEqual(390);
  }
  await page.screenshot({ path: 'test-results/fga-card-sort-mobile.png', animations: 'disabled' });
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await page.getByTestId('battle-library-detail-more-btn').click();
  const pending = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  const download = await pending;
  const result = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(result.card_priority).toBe('WA,WB,WQ,B,A,Q,RB,RA,RQ\nRQ,RA,RB,Q,A,B,WQ,WA,WB');
});

test('one wave selector coordinates card, servant and flags without rewriting imported values on open', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'waves.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '逐波配置',
        card_priority: 'WB,WA,WQ,B,A,Q,RB,RA,RQ',
        servant_priority: '6,5,4,3,2,1',
        use_servant_priority: true,
        auto_skill_brave_chains: 'WithNP,FutureBrave',
        auto_skill_rearrange_cards: 'T,FutureFlag',
      }),
    ),
  });
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await page.getByRole('button', { name: '指令卡设置', exact: true }).click();
  const waves = page.getByRole('group', { name: '选择波次', exact: true });
  await expect(waves.getByRole('button', { name: '波次 2', exact: true })).toBeVisible();
  await waves.getByRole('button', { name: '波次 2', exact: true }).click();
  await expect(page.getByLabel('同从者三连（Brave Chain）', { exact: true })).toHaveValue('FutureBrave');
  await expect(page.getByText('FutureFlag', { exact: true })).toBeVisible();
  await waves.getByRole('button', { name: '新增波次', exact: true }).click();
  await expect(waves.getByRole('button', { name: '新增波次', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('同从者三连（Brave Chain）', { exact: true })).toHaveValue('None');
  await expect(page.getByLabel(/^指令卡重排/)).not.toBeChecked();
  const servants = page.getByRole('group', { name: '从者优先级', exact: true });
  await expect(servants.locator('.fga-priority-token').first()).toHaveText('6');
  await servants.getByRole('button', { name: '队伍位置 5', exact: true }).press('ArrowLeft');
  await waves.getByRole('button', { name: '波次 1', exact: true }).press('Enter');
  await expect(servants.locator('.fga-priority-token').first()).toHaveText('6');
  await expect(page.getByLabel('同从者三连（Brave Chain）', { exact: true })).toHaveValue('WithNP');
  await expect(page.getByLabel(/^指令卡重排/)).toBeChecked();
  await page.getByLabel('启用从者选卡优先级', { exact: true }).uncheck();
  await expect(servants).toHaveCount(0);
  await page.getByLabel('启用从者选卡优先级', { exact: true }).check();
  await waves.getByRole('button', { name: '波次 3', exact: true }).press('Enter');
  await expect(servants.locator('.fga-priority-token').first()).toHaveText('5');
  await waves.getByRole('button', { name: '波次 1', exact: true }).press('Enter');
  await waves.getByRole('button', { name: '删除波次', exact: true }).click();
  await expect(waves.getByRole('button', { name: '波次 3', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await page.getByTestId('battle-library-detail-more-btn').click();
  const pending = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  const download = await pending;
  const result = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(result.auto_skill_brave_chains).toBe('WithNP,FutureBrave');
  expect(result.auto_skill_rearrange_cards).toBe('T,FutureFlag');
  expect(result.servant_priority).toBe('6,5,4,3,2,1\n6,5,4,3,2,1');
});
