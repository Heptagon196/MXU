import { test, expect, type Page } from '@playwright/test';

// Deterministic iframe transport fixture. Real GameData projection is covered by
// Chaldea's host_catalog_data_test; this suite exercises the production host UI.
async function openConfig(page: Page) {
  const rows: Record<string, Record<string, unknown>[]> = {
    servant: [
      {
        id: 504500,
        name: '阿尔托莉雅·卡斯特',
        classId: 5,
        allowedExtraSkills: [
          { id: 940382, name: '活动选项一', eventId: 80514, eventName: '测试活动', groupId: 1 },
          { id: 940383, name: '活动选项二', eventId: 80514, eventName: '测试活动', groupId: 1 },
        ],
        extraPassives: [
          { id: 940474, name: '活动被动测试', events: ['活动测试'], minBond: 0, hidden: false },
          { id: 960502, name: '历史隐藏技能', events: [], minBond: 5, hidden: true },
        ],
        classBoards: [
          { id: 5, name: 'Caster', grand: false, squares: [{ id: 1, name: '刻痕技能测试', level: 1 }, { id: 2, name: '刻痕技能测试二', level: 1 }] },
          { id: 10005, name: 'Grand Caster', grand: true, squares: [{ id: 3, name: '冠位刻痕测试', level: 1 }] },
        ],
        skillChoices: [{ id: 111, slot: 1, name: '技能版本测试', strengthStatus: 0 }],
        npChoices: [{ id: 222, slot: 1, name: '宝具版本测试', strengthStatus: 0 }],
      },
      { id: 505600, name: '变身原始测试', transformId: 505700, skillChoices: [{ id: 333, slot: 1, name: '原始技能', strengthStatus: 0 }], npChoices: [{ id: 444, slot: 1, name: '原始宝具', strengthStatus: 0 }] },
      { id: 505700, name: '变身目标测试', transformId: 505600, skillChoices: [{ id: 555, slot: 1, name: '变身技能', strengthStatus: 0 }], npChoices: [{ id: 666, slot: 1, name: '变身宝具', strengthStatus: 0 }] },
    ],
    craftEssence: [{ id: 9400340, name: '万华镜' }],
    commandCode: [{ id: 8400001, name: '纹章测试', rarity: 3 }],
    skill: [{ id: 5150, name: '自定义攻击力测试', maxLevel: 10, skillType: 'active' }],
    mysticCode: [{ id: 1, name: '魔术礼装·迦勒底' }],
    item: [{ id: 6516, name: '凶骨', category: 'skill' }, { id: 6503, name: '英雄之证', category: 'ascension' }],
    quest: [{ id: 93050101, name: '测试关卡', phases: [1, 3], phasesWithEnemies: [3] }],
  };
  await page.route('**/api/chaldea/catalog', (route) => {
    const q = route.request().postDataJSON() as { kind: string; region: string; ids?: number[]; search?: string; filters?: Record<string, unknown> };
    const all = rows[q.kind] || [];
    const entries = all
      .filter((r) => (!q.ids || q.ids.includes(r.id as number)) && (!q.search || (String(r.name) + ' ' + r.id).includes(q.search)) && Object.entries(q.filters || {}).every(([k, v]) => r[k] === v))
      .map((r) => ({ originalName: r.name, translated: true, aliases: [], icon: null, ...r }));
    return route.fulfill({
      json: {
        kind: q.kind,
        region: q.region,
        dataVersion: 1792854400,
        entries,
        total: entries.length,
        offset: 0,
        nextOffset: null,
        facets: q.kind === 'skill' ? { skillType: ['active'] } : q.kind === 'item' ? { category: ['skill', 'ascension'] } : q.kind === 'commandCode' ? { rarity: [3] } : {},
        missingIds: (q.ids || []).filter((id) => !all.some((r) => r.id === id)),
      },
    });
  });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'catalog.fga', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
      autoskill_name: '资料选单', autoskill_cmd: 'a1', battle_config_mat: ['Proof'],
      fgaa_chaldea: { version: 1, region: 'cn', futureNote: { preserved: true } },
    })),
  });
}

async function saved(page: Page) {
  const save = page.getByRole('button', { name: '保存配置库', exact: true });
  if (await save.isEnabled()) await save.click();
  return page.evaluate(() => JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!).entries[0].data);
}


async function memberPage(page: Page, label: string) {
  const editor = page.getByRole('dialog', { name: '编队', exact: true });
  const back = editor.getByRole('button', { name: '返回编队', exact: true });
  if (label === 'team') { if (await back.count()) await back.click(); return; }
  if (!(await back.count())) await editor.locator('article[data-active=true] .formation-position').click();
  await editor.getByRole('button', { name: label, exact: true }).click();
}
async function cancelFormation(page: Page) {
  await memberPage(page, 'team');
  await page.getByRole('dialog', { name: '编队', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
}

test('catalog search, filters, keyboard choice, cancellation and legacy restoration preserve source fields', async ({ page }) => {
  await openConfig(page);
  await page.getByRole('button', { name: '选择素材', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '素材', exact: true });
  const choices = dialog.getByRole('listbox').getByRole('option');
  await expect(choices).toHaveCount(2);
  await dialog.getByRole('button', { name: '筛选', exact: true }).click();
  await dialog.getByLabel('素材类别', { exact: true }).selectOption('skill');
  await expect(choices).toHaveCount(1);
  await dialog.getByLabel('搜索名称或 ID', { exact: true }).fill('6516');
  await expect(choices).toContainText('凶骨');
  await dialog.getByLabel('搜索名称或 ID', { exact: true }).press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('button', { name: '移除 凶骨', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '确认选择', exact: true }).click();
  let data = await saved(page);
  expect(data.fgaa_chaldea.itemIds).toEqual([6516]);
  expect(data.battle_config_mat).toEqual(['Proof']);
  expect(data.fgaa_chaldea.futureNote).toEqual({ preserved: true });
  await page.getByRole('button', { name: '选择素材', exact: true }).click();
  await dialog.getByRole('button', { name: '清空', exact: true }).click();
  await page.keyboard.press('Escape');
  expect((await saved(page)).fgaa_chaldea.itemIds).toEqual([6516]);
  await page.getByRole('button', { name: '恢复使用历史引用', exact: true }).click();
  data = await saved(page);
  expect(data.fgaa_chaldea.itemIds).toBeUndefined();
  expect(data.battle_config_mat).toEqual(['Proof']);
});

test('full-screen party edits an isolated draft, moves support with its slot and restores through undo', async ({ page }) => {
  await openConfig(page);
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编队', exact: true });
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: '选择位置 3 的从者', exact: true }).click();
  await editor.locator('.formation-member-choice').click();
  const picker = page.getByRole('dialog', { name: '从者', exact: true });
  await picker.getByRole('option', { name: /阿尔托莉雅/ }).click();
  await picker.getByRole('button', { name: '确认选择', exact: true }).click();
  await editor.getByLabel('从者等级', { exact: true }).fill('90');
  await expect(editor.getByLabel('羁绊等级', { exact: true })).toHaveValue('');
  await editor.getByLabel('羁绊等级', { exact: true }).fill('16');
  await editor.getByLabel('固定基础 ATK', { exact: true }).fill('0');
  await editor.getByLabel('固定基础 HP', { exact: true }).fill('12345');
  await memberPage(page, '指令卡与纹章');
  await editor.getByRole('button', { name: '全部不装备纹章', exact: true }).click();
  await editor.getByRole('button', { name: '第 1 张卡的纹章', exact: true }).click();
  const codes = page.getByRole('dialog', { name: '指令纹章', exact: true });
  await codes.getByRole('button', { name: '筛选', exact: true }).click();
  await codes.getByLabel('稀有度', { exact: true }).selectOption('3');
  await codes.getByRole('option', { name: /纹章测试/ }).click();
  await codes.getByRole('button', { name: '确认选择', exact: true }).click();
  await expect(editor.getByRole('button', { name: '第 1 张卡的纹章', exact: true })).toContainText('纹章测试');
  await editor.getByRole('button', { name: '第 1 张卡的纹章', exact: true }).click();
  await codes.getByRole('button', { name: '清空', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(editor.getByRole('button', { name: '第 1 张卡的纹章', exact: true })).toContainText('纹章测试');
  await memberPage(page, '技能与宝具');
  await editor.getByLabel('技能 1 等级', { exact: true }).fill('10');
  await editor.getByLabel('技能 1 版本', { exact: true }).selectOption({ value: '111' });
  await editor.getByLabel('宝具版本', { exact: true }).selectOption({ value: '222' });
  await editor.getByLabel('交换位置', { exact: true }).selectOption({ value: '4' });
  await memberPage(page, 'team');
  await expect(editor.locator('article[data-support=true]')).toContainText('位置 5');
  await editor.getByRole('button', { name: '撤销', exact: true }).click();
  await memberPage(page, 'team');
  await expect(editor.locator('article[data-support=true]')).toContainText('位置 3');
  await editor.getByRole('button', { name: '重做', exact: true }).click();
  await memberPage(page, 'team');
  await expect(editor.locator('article[data-support=true]')).toContainText('位置 5');
  await page.screenshot({ path: 'test-results/formation-desktop.png' });
  await editor.getByRole('button', { name: '保存编队', exact: true }).click();
  const data = await saved(page);
  expect(data.fgaa_chaldea.formation.supportSlot).toBe(4);
  expect(data.fgaa_chaldea.formation.slots[4].commandCodeIds).toEqual([8400001,0,0,0,0]);
  expect(data.fgaa_chaldea.formation.slots[4]).toMatchObject({ svtId: 504500, lv: 90, bondLv: 16, skillLvs: [10, null, null], skillIds: [111, null, null], tdId: 222, atkFou: null, fixedAtk: 0, fixedHp: 12345 });
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  await memberPage(page, '属性');
  await editor.getByRole('button', { name: '设为唯一助战位', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  expect((await saved(page)).fgaa_chaldea.formation.supportSlot).toBe(4);
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  await memberPage(page, 'team');
  await expect(editor.locator('article[data-support=true]')).toContainText('位置 5');
  await editor.getByRole('button', { name: /位置 5/ }).first().click();
  await expect(editor.getByLabel('固定基础 HP', { exact: true })).toHaveValue('12345');
  await editor.getByLabel('固定基础 HP', { exact: true }).fill('');
  await editor.click({ button: 'right' });
  await expect(editor.locator('.formation-team')).toBeVisible();
  await editor.click({ button: 'right' });
  await expect(editor).toHaveCount(0);
  expect((await saved(page)).fgaa_chaldea.formation.slots[4].fixedHp).toBe(12345);
});

test('transformation changes available skills, clears prior versions and persists the explicit form', async ({ page }) => {
  await openConfig(page);
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编队', exact: true });
  await editor.getByRole('button', { name: '选择位置 3 的从者', exact: true }).click();
  await editor.locator('.formation-member-choice').click();
  const picker = page.getByRole('dialog', { name: '从者', exact: true });
  await picker.getByRole('option', { name: /变身原始测试/ }).click();
  await picker.getByRole('button', { name: '确认选择', exact: true }).click();
  await memberPage(page, '技能与宝具');
  const form = editor.getByLabel('战斗形态', { exact: true });
  const skill = editor.getByLabel('技能 1 版本', { exact: true });
  const np = editor.getByLabel('宝具版本', { exact: true });
  await expect(form).toHaveValue('');
  await form.selectOption('0');
  await skill.selectOption('333');
  await np.selectOption('444');
  await form.selectOption('505700');
  await expect(skill).toHaveValue('');
  await expect(np).toHaveValue('');
  await expect(skill.locator('option[value="333"]')).toHaveCount(0);
  await skill.selectOption('555');
  await np.selectOption('666');
  await editor.getByRole('button', { name: '保存编队', exact: true }).click();
  expect((await saved(page)).fgaa_chaldea.formation.slots[2]).toMatchObject({
    svtId: 505600, transformId: 505700, skillIds: [555, null, null], tdId: 666,
  });
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  await editor.locator('.formation-position').nth(2).click();
  await memberPage(page, '技能与宝具');
  await expect(form).toHaveValue('505700');
  await expect(skill).toHaveValue('555');
});

test('mobile quest selection requires an explicit phase and right click cancels a draft', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openConfig(page);
  await page.getByRole('button', { name: '选择关卡', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '关卡', exact: true });
  await dialog.getByRole('option').click();
  const bounds = await dialog.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(844);
  await page.screenshot({ path: 'test-results/catalog-mobile.png' });
  await dialog.getByRole('button', { name: '确认选择', exact: true }).click();
  expect((await saved(page)).fgaa_chaldea.quest).toEqual({ id: 93050101, phase: null });
  await page.getByLabel('关卡阶段', { exact: true }).selectOption('3');
  await page.getByRole('button', { name: '选择关卡', exact: true }).click();
  await dialog.getByRole('button', { name: '清空', exact: true }).click();
  await dialog.click({ button: 'right' });
  await expect(dialog).toHaveCount(0);
  expect((await saved(page)).fgaa_chaldea.quest).toEqual({ id: 93050101, phase: 3 });
  const installQuestVariantMock = () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === 'chaldea_fetch_quest_phase') return { enemyHashes: ['variant-one', 'variant-two'] };
          if (cmd === 'chaldea_query_catalog') {
            const resp = await fetch('/api/chaldea/catalog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args?.query ?? {}) });
            return resp.json();
          }
          return null;
        },
      },
    });
  };
  await page.evaluate(installQuestVariantMock);
  await page.getByRole('button', { name: '读取敌人版本', exact: true }).click();
  await expect(page.getByLabel('敌人版本', { exact: true })).toHaveValue('');
  await page.getByLabel('敌人版本', { exact: true }).selectOption('variant-two');
  expect((await saved(page)).fgaa_chaldea.quest.enemyHash).toBe('variant-two');
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.evaluate(installQuestVariantMock);
  await expect(page.getByLabel('敌人版本', { exact: true })).toHaveValue('variant-two');
  await page.getByLabel('关卡阶段', { exact: true }).selectOption('1');
  expect((await saved(page)).fgaa_chaldea.quest.enemyHash).toBeUndefined();
  await page.getByRole('button', { name: '读取敌人版本', exact: true }).click();
  await page.getByLabel('敌人版本', { exact: true }).selectOption('variant-one');
  await page.getByLabel('数据区服', { exact: true }).selectOption('jp');
  expect((await saved(page)).fgaa_chaldea.quest.enemyHash).toBeUndefined();
});

test('Grand extra equipment has independent picker drafts and survives saving and cancelling', async ({ page }) => {
  await openConfig(page);
  await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'编队',exact:true});
  await memberPage(page, '进阶配置');
  await editor.getByLabel('冠位从者',{exact:true}).selectOption('true');
  await memberPage(page, '进阶配置');
  await editor.getByLabel('冠位羁绊礼装技能转换',{exact:true}).selectOption('true');
  await memberPage(page, '概念礼装');
  for(const kind of ['羁绊礼装','奖励礼装']) {
    await editor.getByRole('button',{name:new RegExp('^'+kind+'：')}).click();
    const picker=page.getByRole('dialog',{name:'概念礼装',exact:true});
    await picker.getByRole('option',{name:/万华镜/}).click();
    await picker.getByRole('button',{name:'确认选择',exact:true}).click();
    await editor.getByLabel(kind+'等级',{exact:true}).fill('80');
    await editor.getByLabel(kind+'满破',{exact:true}).selectOption('true');
  }
  await editor.getByRole('button',{name:/^羁绊礼装：/}).click();
  await page.getByRole('dialog',{name:'概念礼装',exact:true}).getByRole('button',{name:'清空',exact:true}).click();
  await page.keyboard.press('Escape');
  await expect(editor.getByRole('button',{name:/^羁绊礼装：/})).toContainText('万华镜');
  await editor.getByRole('button',{name:'保存编队',exact:true}).click();
  const first=await saved(page);
  expect(first.fgaa_chaldea.formation.slots[0]).toMatchObject({grandSvt:true,grandBondEquipSkillChange:true,bondEquip:{id:9400340,level:80,limitBreak:true},rewardEquip:{id:9400340,level:80,limitBreak:true}});
  await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
  await memberPage(page, '概念礼装');
  await expect(editor.getByLabel('羁绊礼装等级',{exact:true})).toHaveValue('80');
  await memberPage(page, '进阶配置');
  await editor.getByLabel('冠位从者',{exact:true}).selectOption('false');
  await cancelFormation(page);
  expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('class board selection and statistics survive save while cancelling preserves the original',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true});
 await editor.getByRole('button',{name:'选择位置 1 的从者',exact:true}).click();await editor.locator('.formation-member-choice').click();
 const picker=page.getByRole('dialog',{name:'从者',exact:true});await picker.getByRole('option',{name:/阿尔托莉雅/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 await memberPage(page, '进阶配置');await editor.locator('summary').filter({hasText:'职阶刻痕'}).click();
 const ordinary=editor.getByRole('region',{name:'普通刻痕',exact:true});await ordinary.getByRole('button',{name:'全部启用',exact:true}).click();
 await expect(ordinary.getByRole('checkbox').first()).toBeChecked();
 await editor.getByLabel('从者羁绊总等级',{exact:true}).fill('123');
 await editor.getByRole('button',{name:'保存编队',exact:true}).click();
 const first=await saved(page);expect(first.fgaa_chaldea.formation.slots[0]).toMatchObject({classBoardSquares:[1,2],classStatistics:[{classId:5,type:2,typeVal:123}]});
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '进阶配置');await editor.locator('summary').filter({hasText:'职阶刻痕'}).click();
 await expect(editor.getByLabel('从者羁绊总等级',{exact:true})).toHaveValue('123');
 await ordinary.getByRole('button',{name:'全部清空',exact:true}).click();await cancelFormation(page);
 expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('extra passive picks save and hidden rules remain visible without automatic activation',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true});await editor.getByRole('button',{name:'选择位置 1 的从者',exact:true}).click();await editor.locator('.formation-member-choice').click();
 const picker=page.getByRole('dialog',{name:'从者',exact:true});await picker.getByRole('option',{name:/阿尔托莉雅/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 const section=editor.locator('details').filter({hasText:'从者额外被动'});
 await memberPage(page, '进阶配置');await section.locator('summary').click();await expect(section.getByRole('checkbox',{name:/历史隐藏技能/})).toBeDisabled();
 await section.getByRole('button',{name:'全部启用',exact:true}).click();await editor.getByRole('button',{name:'保存编队',exact:true}).click();
 const first=await saved(page);expect(first.fgaa_chaldea.formation.slots[0].extraPassiveIds).toEqual([940474]);
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '进阶配置');await section.locator('summary').click();
 await expect(section.getByRole('checkbox',{name:/活动被动测试/})).toBeChecked();await section.getByRole('button',{name:'全部清空',exact:true}).click();
 await cancelFormation(page);expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('allowed event skills switch within groups and preserve saved drafts on cancel',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true});await editor.getByRole('button',{name:'选择位置 1 的从者',exact:true}).click();await editor.locator('.formation-member-choice').click();
 const picker=page.getByRole('dialog',{name:'从者',exact:true});await picker.getByRole('option',{name:/阿尔托莉雅/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 const section=editor.locator('.formation-allowed-skills');await memberPage(page, '进阶配置');await section.locator('summary').click();
 await section.locator('input[value="940382"]').check();await section.locator('input[value="940383"]').check();
 await expect(section.locator('input[value="940382"]')).not.toBeChecked();
 await editor.getByRole('button',{name:'保存编队',exact:true}).click();const first=await saved(page);
 expect(first.fgaa_chaldea.formation.slots[0].allowedExtraSkillIds).toEqual([940383]);
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '进阶配置');await section.locator('summary').click();
 await expect(section.locator('input[value="940383"]')).toBeChecked();await section.getByRole('button',{name:'全部清空',exact:true}).click();
 await cancelFormation(page);expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('custom passive picker uses grid search filters and preserves levels through save and cancel',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true}),section=editor.locator('.formation-custom-passives');
 await memberPage(page, '进阶配置');await section.locator('summary').click();await section.getByRole('button',{name:'选择自定义技能',exact:true}).click();
 const picker=page.getByRole('dialog',{name:'技能',exact:true});
 await picker.getByRole('button',{name:'筛选',exact:true}).click();await picker.getByLabel('技能类型',{exact:true}).selectOption('active');
 await picker.getByLabel('搜索名称或 ID',{exact:true}).fill('5150');await expect(picker.locator('.fgaa-catalog-grid')).toBeVisible();
 await picker.getByRole('option',{name:/自定义攻击力测试/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 await expect(section.getByLabel('技能 5150 等级',{exact:true})).toHaveValue('');
 await section.getByLabel('技能 5150 等级',{exact:true}).fill('10');await editor.getByRole('button',{name:'保存编队',exact:true}).click();
 const first=await saved(page);expect(first.fgaa_chaldea.formation.slots[0].customPassives).toEqual([{id:5150,level:10}]);
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '进阶配置');await section.locator('summary').click();
 await expect(section.getByLabel('技能 5150 等级',{exact:true})).toHaveValue('10');await section.getByRole('button',{name:'全部清空',exact:true}).click();
 await cancelFormation(page);expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('member full-screen pages preserve attributes equipment and cards across navigation', async ({ page }) => {
  await openConfig(page);
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编队', exact: true });
  await editor.getByRole('button', { name: '选择位置 1 的从者', exact: true }).click();
  await expect(editor.locator('.formation-team')).toHaveCount(0);
  await editor.locator('.formation-member-choice').click();
  const picker = page.getByRole('dialog', { name: '从者', exact: true });
  await picker.getByRole('option', { name: /阿尔托莉雅/ }).click();
  await picker.getByRole('button', { name: '确认选择', exact: true }).click();
  await editor.getByLabel('从者等级', { exact: true }).fill('90');
  await editor.getByRole('button', { name: '技能与宝具', exact: true }).click();
  await editor.getByLabel('技能 1 等级', { exact: true }).fill('10');
  await editor.getByRole('button', { name: '概念礼装', exact: true }).click();
  await editor.getByRole('button', { name: /概念礼装 ·/ }).click();
  const ce = page.getByRole('dialog', { name: '概念礼装', exact: true });
  await ce.getByRole('option', { name: /万华镜/ }).click();
  await ce.getByRole('button', { name: '确认选择', exact: true }).click();
  await editor.getByLabel('礼装等级', { exact: true }).fill('80');
  await editor.getByRole('button', { name: '指令卡与纹章', exact: true }).click();
  await editor.getByRole('button', { name: '全部不装备纹章', exact: true }).click();
  await editor.getByRole('button', { name: '属性', exact: true }).click();
  await expect(editor.getByLabel('从者等级', { exact: true })).toHaveValue('90');
  await page.screenshot({ path: 'test-results/formation-member-pages.png' });
  await page.keyboard.press('Escape');
  await expect(editor.locator('.formation-team')).toBeVisible();
  await editor.getByRole('button', { name: '保存编队', exact: true }).click();
  expect((await saved(page)).fgaa_chaldea.formation.slots[0]).toMatchObject({svtId:504500,lv:90,skillLvs:[10,null,null],ceId:9400340,ceLv:80,commandCodeIds:[0,0,0,0,0]});
});

test('member editor fits a small landscape viewport and returns from nested selection', async ({ page }) => {
  await page.setViewportSize({width:780,height:360});
  await openConfig(page);
  await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'编队',exact:true});
  await editor.getByRole('button',{name:'选择位置 1 的礼装',exact:true}).click();
  await expect(editor.locator('.formation-member-tabs button[aria-current=page]')).toHaveText('概念礼装');
  const bounds=await editor.boundingBox();
  expect(bounds).toEqual({x:0,y:0,width:780,height:360});
  expect(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth)).toBe(true);
  await editor.getByRole('button',{name:/概念礼装 ·/}).click();
  await page.keyboard.press('Escape');
  await expect(editor.locator('.formation-member-tabs')).toBeVisible();
  await editor.getByRole('button',{name:'指令卡与纹章',exact:true}).click();
  await page.screenshot({path:'test-results/formation-member-mobile.png'});
  await editor.click({button:'right',position:{x:5,y:100}});
  await expect(editor.locator('.formation-team')).toBeVisible();
});
