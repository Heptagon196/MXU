import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import zh from '../src/i18n/locales/fgaa-zh-CN';
import { globalDefaults, settingsKey } from '../src/fgaa/globalSettings';

test('hiding SQ preserves an existing task selection but excludes it from new selections', async ({ page }) => {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  const flatten = (value: object, prefix = '', output: Record<string, string> = {}) => {
    for (const [key, item] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      if (typeof item === 'string') output[name] = item;
      else flatten(item, name, output);
    }
    return output;
  };
  await page.route('**/api/interface', route => route.fulfill({
    json: { interface: pi, translations: { zh_cn: flatten(zh) }, basePath: '', dataPath: '/fixture-data' },
  }));
  await page.route('**/i18n/zh-CN.json', route => route.fulfill({ json: flatten(zh) }));
  await page.route('**/api/config', route => route.fulfill({ status: 404 }));
  await page.addInitScript(({ key, values }) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'mxu-config-FGAA',
      JSON.stringify({
        version: '1.0',
        instances: [{ id: 'tasks-sq-fixture', name: '配置 1', tasks: [] }],
        settings: { language: 'zh-CN', onboardingCompleted: true },
        lastActiveInstanceId: 'tasks-sq-fixture',
      }),
    );
    localStorage.setItem(key, JSON.stringify({ version: 1, values }));
  }, { key: settingsKey, values: { ...globalDefaults, hide_sq_in_ap_resources: false } });
  await page.goto('/');
  await page.getByRole('button', { name: '刷本', exact: true }).click();
  const panels = page.getByRole('group', { name: '刷本运行参数', exact: true });
  const first = panels.first();
  await first.getByRole('button', { name: '圣晶石', exact: true }).click();
  await first.getByRole('spinbutton', { name: '补充次数', exact: true }).fill('2');
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: 'FGA', exact: true }).click();
  await page.getByRole('button', { name: 'FGA', exact: true }).click();
  await page.getByRole('switch', { name: '隐藏圣晶石补充体力选项', exact: true }).check();
  await page.getByRole('button', { name: '保存全局设置', exact: true }).click();
  await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)!).values.hide_sq_in_ap_resources,
    settingsKey)).toBe(true);
  await page.getByRole('tab', { name: '自动化', exact: true }).click();
  await expect(first.getByRole('button', { name: '圣晶石', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('2');
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button', { name: '刷本 1', exact: true }).click();
  await expect(panels).toHaveCount(2);
  await expect(panels.nth(1).getByRole('button', { name: '圣晶石', exact: true })).toHaveCount(0);
  await first.getByRole('button', { name: '黄金苹果', exact: true }).click();
  await expect(first.getByRole('button', { name: '圣晶石', exact: true })).toHaveCount(0);
  // O-P0-3: Selecting an apple with no remembered positive count auto-bumps 0 -> 1
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('1');
});

test('FGA project loads through MXU and exposes per-task launch options', async ({ page }) => {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  const flatten = (value: object, prefix = '', output: Record<string, string> = {}) => {
    for (const [key, item] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      if (typeof item === 'string') output[name] = item;
      else flatten(item, name, output);
    }
    return output;
  };
  await page.route('**/api/interface', (route) =>
    route.fulfill({
      json: {
        interface: pi,
        translations: { zh_cn: flatten(zh) },
        basePath: '',
        dataPath: '/fixture-data',
      },
    }),
  );
  await page.route('**/api/config', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
  await page.route('**/i18n/zh-CN.json', (route) => route.fulfill({ json: flatten(zh) }));
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'fgaa.battle-library.v1',
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'fixture-battle',
            data: { autoskill_name: '素材队', autoskill_cmd: 'a1', battle_config_server: 'Cn' },
          },
        ],
      }),
    );
  });
  await page.goto('/');
  await page.getByRole('button', { name: '跳过（DEV）', exact: true }).click();
  // H-P0-1: Fresh launch starts with preset Battle task ready to configure
  const panels = page.getByRole('group', { name: '刷本运行参数', exact: true });
  await expect(panels).toHaveCount(1);
  const first = panels.first();
  await first.getByRole('button', { name: '素材队', exact: true }).click();
  await first.getByRole('checkbox', { name: '限制刷本次数', exact: true }).check();
  await first.getByRole('spinbutton', { name: '刷本次数上限', exact: true }).fill('12');
  // H-P1-1: Refill count input stays hidden while "不补充" is active
  await expect(first.getByTestId('battle-refill-resource-none')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveCount(0);
  await first.getByRole('button', { name: '黄金苹果', exact: true }).click();
  // O-P0-3: Selecting an apple auto-bumps refill_count from 0 -> 1
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('1');
  await first.getByRole('spinbutton', { name: '补充次数', exact: true }).fill('3');
  await first.getByRole('button', { name: '增加补充次数', exact: true }).click();
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('4');
  await first.getByRole('button', { name: '黄金苹果', exact: true }).click();
  await expect(first.getByTestId('battle-refill-resource-none')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveCount(0);
  await first.getByRole('button', { name: '黄金苹果', exact: true }).click();
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('4');
  await first.getByRole('button', { name: '白银苹果', exact: true }).click();
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('1');
  await first.getByRole('spinbutton', { name: '补充次数', exact: true }).fill('7');
  await first.getByRole('button', { name: '黄金苹果', exact: true }).click();
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('4');
  await first.screenshot({ path: 'test-results/fgaa-launcher-panel.png' });
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button', { name: '刷本 1', exact: true }).click();
  await expect(panels).toHaveCount(2);
  await expect(
    panels.nth(1).getByRole('checkbox', { name: '限制刷本次数', exact: true }),
  ).not.toBeChecked();
  await expect(first.getByRole('spinbutton', { name: '刷本次数上限', exact: true })).toHaveValue(
    '12',
  );
  await first.evaluate((element) => {
    let parent = element.parentElement;
    while (parent) {
      if (getComputedStyle(parent).overflowY === 'auto') parent.scrollTop = 0;
      parent = parent.parentElement;
    }
  });
  const toolbarBounds = (await page.locator('.fgaa-task-toolbar:visible').boundingBox())!;
  const taskBounds = (await first.boundingBox())!;
  expect(toolbarBounds.y).toBeGreaterThanOrEqual(taskBounds.y + taskBounds.height);
  await page.screenshot({ path: 'test-results/fgaa-tasks.png', fullPage: true });
  // H-P0-2: Duplicate TabBar "设置" button removed; navigate via top-level "全局设置" tab
  await expect(page.getByRole('button', { name: '设置', exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await expect(page.getByRole('tab', { name: '全局设置', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByRole('button', { name: '外观', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '外观', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '自动化', exact: true }).click();
  await expect(first.getByRole('spinbutton', { name: '刷本次数上限', exact: true })).toHaveValue(
    '12',
  );
  // H-P1-1: Secondary stop/navigation options + reset limits are folded by default
  const moreToggle = first.getByTestId('battle-more-options-toggle');
  await expect(moreToggle).toHaveAttribute('aria-expanded', 'false');
  await moreToggle.click();
  await first.getByRole('button', { name: '重置限制', exact: true }).click();
  await expect(
    first.getByRole('checkbox', { name: '限制刷本次数', exact: true }),
  ).not.toBeChecked();
  await expect(first.getByRole('spinbutton', { name: '刷本次数上限', exact: true })).toHaveCount(0);
  await first.getByRole('checkbox', { name: '限制刷本次数', exact: true }).check();
  await expect(first.getByRole('spinbutton', { name: '刷本次数上限', exact: true })).toHaveValue(
    '1',
  );
  await first.getByRole('checkbox', { name: '限制刷本次数', exact: true }).uncheck();
  await moreToggle.click();
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('4');
  await expect(first.getByRole('button', { name: '素材队', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(first).toBeVisible();
  const bounds = await first.boundingBox();
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(844);
  await page.screenshot({ path: 'test-results/fgaa-launcher-landscape.png', fullPage: true });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const config = JSON.parse(localStorage.getItem('mxu-config-FGAA') ?? '{}');
        return config.instances?.[0]?.tasks?.[0]?.fgaaRefillCounts;
      }),
    )
    .toEqual({ Gold: '4', Silver: '7' });
  await page.reload();
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('4');
  await first.getByRole('button', { name: '白银苹果', exact: true }).click();
  await expect(first.getByRole('spinbutton', { name: '补充次数', exact: true })).toHaveValue('7');
  await panels.nth(1).getByRole('button', { name: '白银苹果', exact: true }).click();
  await expect(
    panels.nth(1).getByRole('spinbutton', { name: '补充次数', exact: true }),
  ).toHaveValue('1');
});

test('FGA utility launchers follow their mode layout and retain gated values', async ({ page }) => {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  const flatten = (value: object, prefix = '', output: Record<string, string> = {}) => {
    for (const [key, item] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      if (typeof item === 'string') output[name] = item;
      else flatten(item, name, output);
    }
    return output;
  };
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
  await page.route('**/i18n/zh-CN.json', (route) => route.fulfill({ json: flatten(zh) }));
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'fgaa.battle-library.v1',
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'fixture-battle',
            data: { autoskill_name: '素材队', autoskill_cmd: 'a1', battle_config_server: 'Cn' },
          },
        ],
      }),
    );
  });
  await page.goto('/');
  await page.getByRole('button', { name: '跳过（DEV）', exact: true }).click();

  // H-P0-1: Fresh launch pre-populates a Battle task, so open Add Task Panel before picking utility modes
  await expect(page.getByRole('group', { name: '刷本运行参数', exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button', { name: '友情点召唤', exact: true }).click();
  const fp = page.getByRole('group', { name: '友情点召唤', exact: true });
  const fpCount = fp.getByRole('spinbutton', { name: '友情点召唤次数上限', exact: true });
  await expect(fpCount).toBeDisabled();
  await fp.getByRole('switch', { name: '限制友情点召唤次数', exact: true }).check();
  await fpCount.fill('17');
  await fp.getByRole('switch', { name: '限制友情点召唤次数', exact: true }).uncheck();
  await expect(fpCount).toHaveValue('17');
  await expect(
    page.locator('#add-task-panel').getByRole('button', { name: '无限池', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button', { name: '无限池', exact: true }).click();
  const lottery = page.getByRole('group', { name: '无限池', exact: true });
  const receive = lottery.getByRole('switch', { name: '礼物箱满时领取种火', exact: true });
  await expect(lottery.getByRole('spinbutton')).toHaveCount(0);
  await receive.check();
  await lottery.getByRole('spinbutton', { name: '每组金种火数量上限', exact: true }).fill('0');
  await expect(
    lottery.getByRole('button', { name: '减少每组金种火数量上限', exact: true }),
  ).toBeDisabled();
  await lottery.getByRole('spinbutton', { name: '金种火总数上限', exact: true }).fill('600');
  await expect(
    lottery.getByRole('button', { name: '增加金种火总数上限', exact: true }),
  ).toBeDisabled();
  await receive.uncheck();
  await receive.check();
  await expect(
    lottery.getByRole('spinbutton', { name: '金种火总数上限', exact: true }),
  ).toHaveValue('600');
  await expect(
    page.locator('#add-task-panel').getByRole('button', { name: '领取礼物', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button', { name: '领取礼物', exact: true }).click();
  const gifts = page.getByRole('group', { name: '领取礼物', exact: true });
  await expect(gifts.getByRole('spinbutton', { name: '金种火总数上限', exact: true })).toHaveValue(
    '100',
  );
  await expect(
    page.locator('#add-task-panel').getByRole('button', { name: '制作礼装炸弹', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button', { name: '制作礼装炸弹', exact: true }).click();
  const bomb = page.getByRole('group', { name: '制作礼装炸弹', exact: true });
  await bomb.getByRole('radio', { name: '2★ 礼装', exact: true }).check();
  await expect(bomb.getByRole('radio', { name: '1★ 礼装', exact: true })).not.toBeChecked();
  await expect(
    page.locator('#add-task-panel').getByRole('button', { name: '从者升级', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button', { name: '从者升级', exact: true }).click();
  const level = page.getByRole('group', { name: '从者升级', exact: true });
  // Servant ascension now uses an explicit 3-way segmented radiogroup (不处理 / 仅跳转 / 自动再临)
  const ascensionGroup = level.getByRole('radiogroup', { name: '满级灵基再临', exact: true });
  await expect(ascensionGroup.getByRole('radio', { name: '不处理', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(level.getByText('不支持对重复从者的灵基再临。', { exact: true })).toHaveCount(0);
  await ascensionGroup.getByRole('radio', { name: '自动再临', exact: true }).click();
  await expect(ascensionGroup.getByRole('radio', { name: '自动再临', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(ascensionGroup.getByRole('radio', { name: '仅跳转', exact: true })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await expect(level.getByText('不支持对重复从者的灵基再临。', { exact: true })).toBeVisible();
  await level.screenshot({ path: 'test-results/fgaa-level-launcher.png' });
  await expect(fpCount).toHaveValue('17');
});
