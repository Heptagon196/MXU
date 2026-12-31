import { test, expect, type Page, type Locator } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';

async function choose(page: Page, trigger: Locator, value: string) {
  await trigger.click();
  await page.getByRole('listbox').locator(`[role="option"][data-value="${value}"]`).click();
}

test('feature tabs retain a saved FGA library and export unknown fields intact', async ({
  page,
}) => {
  const errors: string[] = [];
  await page.route('**/chaldea/index.html', (route) => route.fulfill({ status: 404 }));
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const original = {
    autoskill_name: '素材本',
    autoskill_cmd: 'a(11),0,#,b2',
    autoskill_party: '14',
    future: { keep: [1, true] },
  };
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'sample.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(original)),
  });
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText('素材本');
  await page
    .getByRole('region', { name: '配置名称', exact: true })
    .getByRole('button')
    .first()
    .click();
  await page.getByRole('textbox', { name: '配置名称', exact: true }).fill('素材本 · MXU');
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('已保存');
  await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
  await expect(page.getByRole('tabpanel', { name: 'Chaldea', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '素材本 · MXU',
  );
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '素材本 · MXU',
  );
  await page.getByTestId('battle-library-detail-more-btn').click();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  const download = await downloaded;
  const exported = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(exported).toEqual({ ...original, autoskill_name: '素材本 · MXU' });
  await page.screenshot({ path: 'test-results/fgaa-battle.png', fullPage: true });
  expect(errors).toEqual([]);
});

test('mobile tabs and empty library remain operable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await expect(page.getByLabel('配置名称', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('full-screen editor preserves targets, attacks, history and saved commands', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await expect(page.getByRole('button', { name: '从者 1 技能 1', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '技能顺序', exact: true });
  expect(await editor.boundingBox()).toEqual({ x: 0, y: 0, width: 1360, height: 900 });
  const command = editor.getByLabel('技能指令预览');
  await editor.getByRole('button', { name: '从者 1 技能 1', exact: true }).click();
  await editor.getByRole('checkbox').check();
  await editor.getByRole('button', { name: '从者 1', exact: true }).click();
  await editor.getByRole('button', { name: '从者 1', exact: true }).click();
  await editor.getByRole('button', { name: '添加', exact: true }).click();
  await expect(command).toHaveText('a(11)');
  await editor.getByRole('button', { name: '攻击', exact: true }).click();
  await editor.getByRole('button', { name: '宝具 3', exact: true }).click();
  await editor.getByRole('button', { name: '宝具 1', exact: true }).click();
  await editor
    .getByRole('group', { name: '宝具前普通卡数' })
    .getByRole('button', { name: '1', exact: true })
    .click();
  await expect(
    editor
      .getByRole('group', { name: '宝具前普通卡数' })
      .getByRole('button', { name: '1', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: 'test-results/fgaa-fullscreen-attack.png' });
  await editor.getByRole('button', { name: '出牌 → 下一波次', exact: true }).click();
  await expect(command).toHaveText('a(11)64n1,#,');
  await editor.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(command).toHaveText('a(11)');
  await editor.getByRole('button', { name: '重做', exact: true }).click();
  await expect(command).toHaveText('a(11)64n1,#,');
  await editor.getByRole('button', { name: '开头', exact: true }).click();
  await editor.getByRole('button', { name: '1. a(11)', exact: true }).click();
  await editor.getByRole('button', { name: '敌方 2', exact: true }).click();
  await expect(command).toHaveText('a(11)t264n1,#,');
  await expect(editor.getByRole('button', { name: '敌方 2', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await editor.getByRole('button', { name: '波次 2', exact: true }).click();
  await expect(editor.getByRole('button', { name: '敌方 2', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await editor.getByRole('button', { name: '开头', exact: true }).click();
  await page.screenshot({ path: 'test-results/fgaa-fullscreen-main.png' });
  await editor.getByRole('button', { name: '完成编辑', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: '技能顺序', exact: true }).getByLabel('技能指令预览'),
  ).toHaveText('a(11)t264n1,#,');
});

test('full-screen steps cancel safely and restore entry focus in a short viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  const entry = page.getByRole('button', { name: '编辑技能顺序', exact: true });
  await entry.click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: '从者 1 技能 1', exact: true }).click();
  await editor.getByRole('checkbox').check();
  for (let i = 0; i < 20; i++)
    await editor.getByRole('button', { name: '从者 1', exact: true }).click();
  await editor.getByRole('button', { name: '添加', exact: true }).scrollIntoViewIfNeeded();
  await expect(editor.getByRole('button', { name: '添加', exact: true })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(editor.getByRole('button', { name: '攻击', exact: true })).toBeVisible();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('尚未配置技能顺序');
  await editor.getByRole('button', { name: '御主技能', exact: true }).click();
  await editor.getByRole('button', { name: '换人', exact: true }).click();
  await editor
    .getByRole('group', { name: '前排位置' })
    .getByRole('button', { name: '从者 2', exact: true })
    .click();
  await editor
    .getByRole('group', { name: '后排位置' })
    .getByRole('button', { name: '从者 6', exact: true })
    .click();
  await editor.getByRole('button', { name: '换人', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('x23');
  await editor.getByRole('button', { name: '从者 2 技能 2', exact: true }).click();
  await page.screenshot({ path: 'test-results/fgaa-fullscreen-target-short.png' });
  // Right-clicking a control cancels the step, without inserting its action.
  await editor.getByRole('button', { name: '从者 1', exact: true }).click({ button: 'right' });
  await expect(editor.getByLabel('技能指令预览')).toHaveText('x23');
  await editor.getByRole('button', { name: '重设', exact: true }).click();
  await editor.getByRole('alertdialog').click({ button: 'right' });
  await expect(editor.getByRole('alertdialog')).toHaveCount(0);
  await expect(editor.getByLabel('技能指令预览')).toHaveText('x23');
  await editor.getByRole('button', { name: '攻击', exact: true }).click({ button: 'right' });
  await expect(editor).toHaveCount(0);
  await expect(entry).toBeFocused();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: '技能顺序', exact: true }).getByLabel('技能指令预览'),
  ).toHaveText('x23');
});

test('invalid merged attacks leave the original configuration editable', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'attacks.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ autoskill_name: '出牌边界', autoskill_cmd: 'n2an2' })),
  });
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: '2. a', exact: true }).click();
  await editor.getByRole('button', { name: '删除选中动作', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('原指令未修改');
  await expect(editor.getByLabel('技能指令预览')).toHaveText('n2an2');
  await editor.getByRole('button', { name: '敌方 1', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('n2at1n2');
});

test('battle settings export original FGA types and retain inactive support values', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByRole('button', { name: '出战队伍', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '队伍 15', exact: true }).click();
  const advancedToggle = page.getByTestId('advanced-battle-strategy-toggle');
  await expect(advancedToggle).toHaveAttribute('aria-expanded', 'false');
  await advancedToggle.click();
  await page.getByRole('button', { name: '指令卡设置', exact: true }).click();
  const cards = page.getByRole('group', { name: '指令卡优先级', exact: true });
  await cards.getByRole('button', { name: '克制 Arts', exact: true }).press('ArrowLeft');
  await page.getByRole('button', { name: '新增波次', exact: true }).click();
  await cards.getByRole('button', { name: '克制 Quick', exact: true }).press('ArrowLeft');
  await page.getByLabel('启用从者选卡优先级', { exact: true }).check();
  await page.getByRole('button', { name: '波次 1', exact: true }).click();
  const servants = page.getByRole('group', { name: '从者优先级', exact: true });
  await servants.getByRole('button', { name: '队伍位置 2', exact: true }).press('ArrowLeft');
  await page.getByLabel('同从者三连（Brave Chain）', { exact: true }).selectOption('WithNP');
  await page.getByLabel(/^指令卡重排/).check();
  await page.getByRole('button', { name: '波次 2', exact: true }).click();
  await page.getByLabel('同从者三连（Brave Chain）', { exact: true }).selectOption('Avoid');
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await page.getByLabel('洗牌条件', { exact: true }).selectOption('NoNPMatching');
  await page.getByRole('button', { name: '减少洗牌波次', exact: true }).click();
  await page.getByRole('button', { name: '技能与宝具连发', exact: true }).click();
  await page.getByLabel('自动选择敌方目标', { exact: true }).check();
  const skillSpam = page.getByRole('group', { name: '技能 1', exact: true });
  await skillSpam.getByLabel('触发条件', { exact: true }).selectOption('Danger');
  await skillSpam.getByLabel('技能目标', { exact: true }).selectOption('Self');
  await skillSpam.getByRole('checkbox', { name: '波次 1', exact: true }).uncheck();
  await skillSpam.locator('summary').click();
  await skillSpam.getByRole('button', { name: '添加波次', exact: true }).click();
  await skillSpam.getByLabel('触发条件', { exact: true }).selectOption('None');
  await expect(skillSpam.getByLabel('技能目标', { exact: true })).toHaveCount(0);
  await skillSpam.getByLabel('触发条件', { exact: true }).selectOption('Danger');
  await expect(skillSpam.getByLabel('技能目标', { exact: true })).toHaveValue('Self');
  await expect(skillSpam.getByRole('checkbox', { name: '波次 4', exact: true })).toBeChecked();
  await skillSpam.getByLabel('触发条件', { exact: true }).selectOption('None');
  await page.getByTestId('spam-slot-btn-6').click();
  await page
    .getByRole('group', { name: '宝具', exact: true })
    .getByLabel('触发条件', { exact: true })
    .selectOption('Spam');
  await page.getByRole('button', { name: '返回', exact: true }).click();
  const serverSelect = page.getByLabel('游戏区服', { exact: true });
  await serverSelect.selectOption('jp');
  await serverSelect.selectOption('cn');
  await page.getByRole('button', { name: '素材统计', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索素材' }).fill('Bone');
  await page.getByRole('checkbox', { name: '凶骨', exact: true }).check();
  await page.getByRole('searchbox', { name: '搜索素材' }).fill('英雄');
  await page.getByRole('checkbox', { name: '英雄之证', exact: true }).check();
  await page.getByRole('checkbox', { name: '英雄之证', exact: true }).uncheck();
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await page.getByRole('button', { name: '启用 Raid 回合延时', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '开启', exact: true }).click();
  for (let i = 0; i < 4; i++)
    await page.getByRole('button', { name: '增加延时', exact: true }).click();
  await page.getByRole('button', { name: '确认', exact: true }).click();
  const supportCard = page.getByTestId('unified-support-card');
  await supportCard
    .getByRole('group', { name: '助战职阶', exact: true })
    .getByRole('button', { name: '术', exact: true })
    .click();
  await supportCard.getByRole('switch', { name: '同时检查全部职阶', exact: true }).check();
  await supportCard.getByTestId('legacy-fga-support-toggle').click();
  await supportCard.getByRole('button', { name: /从者匹配项/ }).click();
  await page.getByText('手动编辑图像引用', { exact: true }).click();
  await page.getByRole('textbox', { name: '从者匹配项', exact: true }).fill('servant-a\nservant-b\nservant-a');
  await page.getByTestId('support-picker-confirm-btn').click();
  await supportCard.getByLabel('冠位从者', { exact: true }).check();
  await supportCard.getByRole('button', { name: /礼装匹配项/ }).click();
  await page.getByText('手动编辑图像引用', { exact: true }).click();
  await page.getByRole('textbox', { name: '礼装匹配项', exact: true }).fill('ce-a');
  await page.getByTestId('support-picker-confirm-btn').click();
  await supportCard.getByRole('switch', { name: '礼装必须满破', exact: true }).check();
  await supportCard.getByLabel('羁绊礼装效果', { exact: true }).selectOption('NP');
  await supportCard
    .getByRole('group', { name: '助战选择方式', exact: true })
    .getByRole('button', { name: '等待手动选择', exact: true })
    .click();
  await expect(supportCard.getByTestId('legacy-fga-support-toggle')).toHaveCount(0);
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  await page.getByTestId('battle-library-detail-more-btn').click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  const download = await downloadPromise;
  const exported = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(exported).toMatchObject({
    autoskill_party: '14',
    battle_config_mat: ['Bone'],
    card_priority: 'WA,WB,WQ,B,A,Q,RB,RA,RQ\nWA,WQ,WB,B,A,Q,RB,RA,RQ',
    servant_priority: '2,1,3,4,5,6\n1,2,3,4,5,6',
    use_servant_priority: true,
    auto_skill_brave_chains: 'WithNP,Avoid',
    auto_skill_rearrange_cards: 'T,F',
    shuffle_cards: 'NoNPMatching',
    shuffle_cards_wave: 2,
    battle_config_server: 'Cn',
    add_raid_delay: true,
    raid_delay_seconds: '7',
    auto_choose_target: true,
    autoskill_support_class: 'Caster',
    also_check_all: true,
    support_pref_servant_list: ['servant-a', 'servant-b'],
    support_pref_ce_mlb: true,
    support_bond_ce_effect: 'NP',
    support_mode: 'Manual',
  });
  await writeFile('test-results/fgaa-settings.fga', JSON.stringify(exported));
  expect(typeof exported.spam_x).toBe('string');
  const spam = JSON.parse(exported.spam_x);
  expect(spam[0].skills[0]).toEqual({ spam: 'None', target: 'Self', waves: [2, 3, 4] });
  expect(spam[5].np.spam).toBe('Spam');
  expect(spam[1].np.spam).toBe('None');
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(page.getByTestId('advanced-strategy-badges')).toContainText('击退战 7s');
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await expect(page.getByRole('button', { name: '启用 Raid 回合延时', exact: true })).toContainText(
    '7s',
  );
  await supportCard
    .getByRole('group', { name: '助战选择方式', exact: true })
    .getByRole('button', { name: '按条件筛选', exact: true })
    .click();
  await expect(supportCard.getByRole('switch', { name: '礼装必须满破', exact: true })).toBeChecked();
  await supportCard.getByTestId('legacy-fga-support-toggle').click();
  await expect(supportCard.getByRole('button', { name: /从者匹配项/ })).toContainText(
    'servant-a、servant-b',
  );
  await page.getByRole('button', { name: '素材统计', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '凶骨', exact: true })).toBeChecked();
  await page.getByRole('searchbox', { name: '搜索素材' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/fgaa-materials.png', fullPage: true });
});

test('material selection preserves unknown imported identifiers', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'future.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({ autoskill_name: '未来素材', battle_config_mat: ['FutureMaterial'] }),
    ),
  });
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await page.getByRole('button', { name: '素材统计', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索素材' }).fill('凶骨');
  await page.getByRole('checkbox', { name: '凶骨', exact: true }).check();
  await page.getByRole('searchbox', { name: '搜索素材' }).fill('');
  await expect(page.getByRole('checkbox', { name: 'FutureMaterial', exact: true })).toBeChecked();
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await page.getByTestId('battle-library-detail-more-btn').click();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  const download = await downloaded;
  expect(JSON.parse(await readFile((await download.path())!, 'utf8')).battle_config_mat).toEqual([
    'FutureMaterial',
    'Bone',
  ]);
});

test('FGA party dialog selects a numbered circle and restores focus', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.setViewportSize({ width: 640, height: 360 });
  const trigger = page.getByRole('button', { name: '出战队伍', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  const last = dialog.locator('.fga-party-grid button').last();
  await expect(last).toBeInViewport();
  await last.focus();
  await last.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toContainText('15');
  await trigger.click();
  await expect(dialog.locator('.fga-party-grid button').last()).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await dialog.press('Escape');
  await expect(trigger).toContainText('15');
});

test.describe('mobile skill maker', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('requests landscape fullscreen and restores display on exit', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.setItem(
        'fgaa.editor-preferences.v1',
        JSON.stringify({ classicSkillEditor: true, battleEditorView: 'classic', skillConfirm: false }),
      );
      const calls: string[] = [];
      Object.assign(window, { skillDisplayCalls: calls });
      let fullscreen = false;
      Object.defineProperty(document, 'fullscreenElement', {
        get: () => (fullscreen ? document.documentElement : null),
      });
      Object.defineProperty(Element.prototype, 'requestFullscreen', {
        value: async () => {
          calls.push('fullscreen');
          fullscreen = true;
        },
      });
      Object.defineProperty(document, 'exitFullscreen', {
        value: async () => {
          calls.push('exit');
          fullscreen = false;
        },
      });
      Object.defineProperty(screen.orientation, 'lock', {
        value: async (value: string) => {
          calls.push(`lock:${value}`);
        },
      });
      Object.defineProperty(screen.orientation, 'unlock', { value: () => calls.push('unlock') });
    });
    await page.goto('/');
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    await page.getByRole('button', { name: '新建配置', exact: true }).click();
    await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
    await expect(
      page.getByText('请将设备横屏，使用全屏技能编辑器。', { exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    const editor = page.getByRole('dialog');
    await expect(
      editor.getByRole('button', { name: '从者 3 技能 3', exact: true }),
    ).toBeInViewport();
    await expect(editor.getByRole('button', { name: '从者 1 技能 1', exact: true })).toHaveCSS(
      'background-color',
      'rgb(198, 40, 40)',
    );
    await expect(editor.getByRole('button', { name: '从者 2 技能 1', exact: true })).toHaveCSS(
      'background-color',
      'rgb(2, 119, 189)',
    );
    await expect(editor.getByRole('button', { name: '从者 3 技能 1', exact: true })).toHaveCSS(
      'background-color',
      'rgb(245, 127, 23)',
    );
    await page.screenshot({ path: 'test-results/fgaa-fga-landscape.png' });
    await editor.getByRole('button', { name: '完成编辑', exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { skillDisplayCalls: string[] }).skillDisplayCalls,
        ),
      )
      .toEqual(['fullscreen', 'lock:landscape', 'unlock', 'exit']);
  });
});

test('FGA attack limits and reset preserve recoverable command editing', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: '攻击', exact: true }).click();
  const before = editor.getByRole('group', { name: '宝具前普通卡数' });
  await before.getByRole('button', { name: '2', exact: true }).click();
  await editor.getByRole('button', { name: '宝具 1', exact: true }).click();
  await editor.getByRole('button', { name: '宝具 2', exact: true }).click();
  await expect(editor.getByRole('button', { name: '宝具 1', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await editor.getByRole('button', { name: '出牌 → 下一回合', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('5n2,');
  await editor.getByRole('button', { name: '重设', exact: true }).click();
  await editor.getByRole('alertdialog').getByRole('button', { name: '取消', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('5n2,');
  await editor.getByRole('button', { name: '重设', exact: true }).click();
  await editor.getByRole('alertdialog').getByRole('button', { name: '重设', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('尚未配置技能顺序');
  await editor.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(editor.getByLabel('技能指令预览')).toHaveText('5n2,');
});
