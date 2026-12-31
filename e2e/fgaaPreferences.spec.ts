import { test, expect } from '@playwright/test';

test('FGA preference edits commit explicitly and cancellation preserves config', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  const card = page.getByRole('region', { name: '配置名称', exact: true });
  await card.getByRole('button').first().click();
  await page.getByRole('textbox', { name: '配置名称', exact: true }).fill('取消的名称');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(card).toContainText('新战斗配置');
  await card.getByRole('button').first().click();
  await page.getByRole('textbox', { name: '配置名称', exact: true }).fill('');
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('名称不能为空。');
  await page.getByRole('textbox', { name: '配置名称', exact: true }).fill('FGA 布局');
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能指令文本', exact: true }).click();
  await page.getByRole('textbox', { name: '技能顺序', exact: true }).fill('a1');
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await expect(page.getByRole('button', { name: '编辑技能顺序', exact: true })).toContainText('a1');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(card).toContainText('FGA 布局');
  await expect(page.getByRole('button', { name: '编辑技能顺序', exact: true })).toContainText('a1');
  await page.screenshot({ path: 'test-results/fga-preferences.png', fullPage: true });
});

test('shuffle card matches FGA visibility and preserves the chosen wave while disabled', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  const card = page.getByRole('region', { name: '洗牌', exact: true });
  const condition = card.getByLabel('洗牌条件', { exact: true });
  await expect(card.getByRole('group', { name: '洗牌波次', exact: true })).toHaveCount(0);
  await condition.selectOption('NoEffective');
  await expect(card.locator('output')).toHaveText('3');
  await expect(card.getByRole('button', { name: '增加洗牌波次', exact: true })).toBeDisabled();
  await card.getByRole('button', { name: '减少洗牌波次', exact: true }).click();
  await card.getByRole('button', { name: '减少洗牌波次', exact: true }).click();
  await expect(card.locator('output')).toHaveText('1');
  await expect(card.getByRole('button', { name: '减少洗牌波次', exact: true })).toBeDisabled();
  await condition.selectOption('None');
  await expect(card.locator('output')).toHaveCount(0);
  await condition.selectOption('NoNPMatching');
  await expect(card.locator('output')).toHaveText('1');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(page.getByTestId('advanced-strategy-badges')).toContainText('W1');
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await expect(condition).toHaveValue('NoNPMatching');
  await expect(card.locator('output')).toHaveText('1');
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/fga-shuffle-mobile.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('support preferences follow FGA conditional layout and right-click returns without losing values', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'support.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '助战布局',
        autoskill_support_class: 'Caster',
        also_check_all: true,
        support_pref_servant_list: ['servant-a'],
        support_pref_ce_list: ['ce-a'],
        support_pref_ce_mlb: true,
        support_grand_servant: true,
        support_skill_max_1: true,
        support_bond_ce_effect: 'NP',
        support_friend_names_list: ['friend-a'],
        support_friends_only: true,
      }),
    ),
  });
  const card = page.getByTestId('unified-support-card');
  const caster = card.getByRole('button', { name: '术', exact: true });
  await expect(caster).toHaveAttribute('aria-pressed', 'true');
  await expect(card.getByRole('switch', { name: '同时检查全部职阶', exact: true })).toBeChecked();
  await caster.click();
  await expect(caster).toHaveAttribute('aria-pressed', 'false');
  await expect(card.getByRole('switch', { name: '同时检查全部职阶', exact: true })).toHaveCount(0);
  await caster.click();
  await expect(card.getByRole('switch', { name: '同时检查全部职阶', exact: true })).toBeChecked();
  await expect(card.getByRole('switch', { name: '礼装必须满破', exact: true })).toBeChecked();
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/fga-support-mobile.png' });
  await card.getByTestId('legacy-fga-support-toggle').click();
  await expect(card.getByLabel('羁绊礼装效果', { exact: true })).toHaveValue('NP');
  await card.getByLabel('冠位从者', { exact: true }).uncheck();
  await expect(card.getByLabel('羁绊礼装效果', { exact: true })).toHaveCount(0);
  await card.getByLabel('冠位从者', { exact: true }).check();
  await expect(card.getByLabel('羁绊礼装效果', { exact: true })).toHaveValue('NP');
  await card.getByRole('button', { name: '技能 2 必须满级', exact: true }).click();
  await expect(card.getByRole('button', { name: '技能 2 必须满级', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.screenshot({ path: 'test-results/fga-support-preferred-mobile.png' });
  const servantTrigger = card.getByRole('button', { name: /从者匹配项/ });
  await servantTrigger.click();
  const picker = page.getByRole('dialog', { name: '从者匹配项', exact: true });
  await picker.locator('h1').click({ button: 'right' });
  await expect(picker).toHaveCount(0);
  await expect(servantTrigger).toBeFocused();
  await card
    .getByRole('group', { name: '助战选择方式', exact: true })
    .getByRole('button', { name: '等待手动选择', exact: true })
    .click();
  await expect(card.getByRole('group', { name: '未找到助战时', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await card
    .getByRole('group', { name: '助战选择方式', exact: true })
    .getByRole('button', { name: '按条件筛选', exact: true })
    .click();
  await expect(card.getByRole('switch', { name: '礼装必须满破', exact: true })).toBeChecked();
  await card.getByTestId('legacy-fga-support-toggle').click();
  await expect(card.getByRole('button', { name: '技能 1 必须满级', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(card.getByRole('button', { name: '技能 2 必须满级', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(card.getByRole('button', { name: '技能 3 必须满级', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('FGA summary shows imported values and RAID edits require confirmation', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'summary.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '摘要配置',
        autoskill_party: '14',
        battle_config_mat: ['Bone', 'FutureMaterial'],
        battle_config_server: 'Cn',
        add_raid_delay: true,
        raid_delay_seconds: '7',
        card_priority: 'WA,WB,WQ,B,A,Q,RB,RA,RQ',
      }),
    ),
  });
  const basics = page.getByTestId('battle-basics-card');
  const advancedCard = page.getByTestId('advanced-battle-strategy-card');
  await expect(basics.getByRole('button', { name: '出战队伍', exact: true })).toContainText('15');
  await expect(basics.getByLabel('游戏区服', { exact: true })).toHaveValue('cn');
  await expect(advancedCard.getByTestId('advanced-strategy-badges')).toContainText('指令卡自定义');
  await expect(advancedCard.getByTestId('advanced-strategy-badges')).toContainText('击退战 7s');
  await expect(advancedCard.getByTestId('advanced-strategy-badges')).toContainText('素材统计 2 项');
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await expect(advancedCard.getByRole('button', { name: '素材统计', exact: true })).toContainText(
    'FutureMaterial',
  );
  await expect(advancedCard.getByRole('button', { name: '指令卡设置', exact: true })).toContainText(
    'WA, WB, WQ',
  );
  await page.screenshot({ path: 'test-results/fga-summary-desktop.png' });
  const raid = advancedCard.getByRole('button', { name: '启用 Raid 回合延时', exact: true });
  await raid.click();
  let dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '增加延时', exact: true }).click();
  await expect(dialog.locator('output')).toHaveText('8s');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(raid).toContainText('7s');
  await raid.click();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog.locator('output')).toHaveCount(0);
  await dialog.getByRole('button', { name: '开启', exact: true }).click();
  await expect(dialog.locator('output')).toHaveText('7s');
  await dialog.getByRole('button', { name: '增加延时', exact: true }).click();
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  await expect(raid).toContainText('8s');
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(advancedCard.getByTestId('advanced-strategy-badges')).toContainText('击退战 8s');
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await expect(raid).toContainText('8s');
  await page.setViewportSize({ width: 390, height: 844 });
  await advancedCard.scrollIntoViewIfNeeded();
  for (const button of await advancedCard.getByRole('button').all()) {
    const box = await button.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  await page.screenshot({ path: 'test-results/fga-summary-mobile.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('material dialog keeps edits local until confirmed and uses the pinned FGA images', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'materials.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '素材弹窗',
        battle_config_mat: ['Bone', 'FutureMaterial'],
      }),
    ),
  });
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  const trigger = page.getByRole('button', { name: '素材统计', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '素材统计', exact: true });
  const rows = dialog.getByRole('checkbox');
  await expect(rows.nth(0)).toHaveAccessibleName('凶骨');
  await expect(rows.nth(1)).toHaveAccessibleName('FutureMaterial');
  const image = dialog.getByRole('img', { name: '凶骨', exact: true });
  await expect(image).toHaveAttribute('src', '/fga/materials/Bone.png');
  expect(
    await image.evaluate((element) => (element as HTMLImageElement).naturalWidth),
  ).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: '清空', exact: true }).click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(trigger.getByRole('img', { name: '凶骨', exact: true })).toBeVisible();
  await expect(trigger).toContainText('FutureMaterial');
  await trigger.click();
  await dialog.getByRole('checkbox', { name: 'FutureMaterial', exact: true }).uncheck();
  await dialog.getByRole('searchbox').fill('Proof');
  await dialog.getByRole('checkbox', { name: '英雄之证', exact: true }).check();
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  await expect(trigger).not.toContainText('FutureMaterial');
  await expect(trigger.getByRole('img', { name: '英雄之证', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await trigger.click();
  await expect(dialog.getByRole('checkbox', { name: '凶骨', exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: '英雄之证', exact: true })).toBeChecked();
  await expect(dialog.getByRole('button', { name: '确认', exact: true })).toBeInViewport();
  await page.screenshot({ path: 'test-results/fga-material-dialog-mobile.png' });
  await dialog.getByRole('button', { name: '清空', exact: true }).click();
  await dialog.press('Escape');
  await expect(trigger.getByRole('img', { name: '凶骨', exact: true })).toBeVisible();
});

test('support image picker cancels locally, retains missing references and returns one level', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'support-picker.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '选择器测试',
        support_pref_servant_list: ['missing-a', 'missing-b'],
      }),
    ),
  });
  const legacySection = page.getByTestId('legacy-fga-support-compat');
  await legacySection.getByTestId('legacy-fga-support-toggle').click();
  await legacySection.getByRole('button', { name: /从者匹配项/ }).click();
  const picker = page.getByRole('dialog', { name: '从者匹配项', exact: true });
  await picker.getByRole('checkbox', { name: /missing-a/ }).uncheck();
  await picker.locator('h1').click({ button: 'right' });
  await expect(picker).toHaveCount(0);
  await expect(legacySection).toBeVisible();
  await expect(legacySection.getByRole('button', { name: /从者匹配项/ })).toContainText(
    'missing-a、missing-b',
  );
  await legacySection.getByRole('button', { name: /从者匹配项/ }).click();
  await expect(picker.getByRole('checkbox', { name: /missing-a/ })).toBeChecked();
  await picker.getByRole('checkbox', { name: /missing-a/ }).uncheck();
  await picker.getByTestId('support-picker-confirm-btn').click();
  await expect(legacySection.getByRole('button', { name: /从者匹配项/ })).toContainText('missing-b');
  await legacySection.getByRole('button', { name: /从者匹配项/ }).click();
  await picker.getByText('手动编辑图像引用', { exact: true }).click();
  await picker
    .getByRole('textbox', { name: '从者匹配项', exact: true })
    .fill('missing-b\ncustom.png');
  await picker.getByTestId('support-picker-confirm-btn').click();
  await expect(legacySection.getByRole('button', { name: /从者匹配项/ })).toContainText(
    'missing-b、custom.png',
  );
  await legacySection.getByRole('button', { name: /从者匹配项/ }).click();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(legacySection).toBeVisible();
});

test('localized support labels never replace runtime image references', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'localized-support.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '中文助战',
        support_pref_servant_list: ['Artoria (Caster)', 'custom-servant'],
        support_pref_ce_list: ['Black Grail.png'],
      }),
    ),
  });
  const legacySection = page.getByTestId('legacy-fga-support-compat');
  await legacySection.getByTestId('legacy-fga-support-toggle').click();
  await expect(legacySection.getByRole('button', { name: /从者匹配项/ })).toContainText(
    '阿尔托莉雅(Caster)、custom-servant',
  );
  await legacySection.getByRole('button', { name: /从者匹配项/ }).click();
  const picker = page.getByRole('dialog', { name: '从者匹配项', exact: true });
  await expect(picker.getByRole('checkbox', { name: /阿尔托莉雅/ })).toBeChecked();
  await picker.getByTestId('support-picker-confirm-btn').click();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  const library = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!),
  );
  expect(JSON.stringify(library)).toContain('Artoria (Caster)');
  expect(JSON.stringify(library)).toContain('Black Grail.png');
  expect(JSON.stringify(library)).not.toContain('阿尔托莉雅');
});

test('support picker actions stay visible while a long list scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'long-support.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        autoskill_name: '长列表',
        support_pref_servant_list: Array.from({ length: 60 }, (_, i) => `custom-${i}`),
      }),
    ),
  });
  const legacySection = page.getByTestId('legacy-fga-support-compat');
  await legacySection.getByTestId('legacy-fga-support-toggle').click();
  await legacySection.getByRole('button', { name: /从者匹配项/ }).click();
  const picker = page.getByRole('dialog', { name: '从者匹配项', exact: true });
  for (const name of ['清空', '取消', '确认选择']) {
    const box = await picker.getByRole('button', { name, exact: true }).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(390);
  }
  await picker.getByRole('checkbox', { name: /^custom-0 / }).uncheck();
  await page.screenshot({ path: 'test-results/fgaa-support-fixed-actions.png' });
  await picker.getByRole('button', { name: '取消', exact: true }).click();
  await expect(picker).toHaveCount(0);
});
