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
        skillChoices: [
          { id: 111, slot: 1, name: '技能版本测试', strengthStatus: 0 },
          { id: 112, slot: 1, name: '技能版本强化', strengthStatus: 1 },
        ],
        npChoices: [
          { id: 222, slot: 1, name: '宝具版本测试', strengthStatus: 0 },
          { id: 223, slot: 1, name: '宝具版本强化', strengthStatus: 1 },
        ],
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
  await editor.getByRole('tab', { name: label, exact: true }).click();
}
async function setSlider(scope: ReturnType<Page['locator']>, label: string, value: string) {
  if (value === '') {
    await scope.getByRole('button', { name: `${label} 清空`, exact: true }).click();
    return;
  }
  const slider = scope.getByRole('slider', { name: label, exact: true });
  const isEmpty = (await slider.getAttribute('data-empty')) === 'true';
  const curVal = await slider.inputValue();
  if (isEmpty && curVal === value) {
    await slider.click({ position: { x: 4, y: 12 } });
    return;
  }
  await slider.fill(value);
}
async function setChoice(scope: ReturnType<Page['locator']>, label: string, optionLabel: string) {
  await scope.getByRole('group', { name: label, exact: true }).getByRole('button', { name: optionLabel, exact: true }).click();
}
async function cancelFormation(page: Page) {
  await memberPage(page, 'team');
  await page.getByRole('dialog', { name: '编队', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
}

test('catalog search, filters, keyboard choice, cancellation and legacy restoration preserve source fields', async ({ page }) => {
  await openConfig(page);
  await page.getByTestId('advanced-battle-strategy-toggle').click();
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
  await page.getByRole('button', { name: '选择素材', exact: true }).click();
  await dialog.getByRole('button', { name: '清空', exact: true }).click();
  await dialog.getByRole('button', { name: '确认选择', exact: true }).click();
  data = await saved(page);
  expect(data.fgaa_chaldea.itemIds).toEqual([]);
  expect(data.battle_config_mat).toEqual(['Proof']);
  expect(data.fgaa_chaldea.futureNote).toEqual({ preserved: true });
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
  // Zero system-IME text/number inputs in formation editor
  await expect(editor.locator('input[type="number"], input[type="text"]')).toHaveCount(0);
  await expect(editor.getByRole('slider', { name: '从者等级', exact: true })).toHaveValue('90');
  await expect(editor.getByRole('slider', { name: '技能 1 等级', exact: true })).toHaveValue('10');
  await expect(editor.getByRole('slider', { name: '技能 2 等级', exact: true })).toHaveValue('10');
  await expect(editor.getByRole('slider', { name: '技能 3 等级', exact: true })).toHaveValue('10');
  await expect(editor.getByRole('slider', { name: '追加技能 1 等级', exact: true })).toHaveAttribute('data-empty', 'true');
  await expect(editor.getByRole('slider', { name: '追加技能 2 等级', exact: true })).toHaveValue('10');
  await expect(editor.getByRole('slider', { name: '追加技能 5 等级', exact: true })).toHaveValue('10');
  await expect(editor.getByRole('slider', { name: '羁绊等级', exact: true })).toHaveAttribute('data-empty', 'true');
  await setSlider(editor, '羁绊等级', '16');
  const formVersionsDetails = editor.getByTestId('formation-form-versions-details');
  await expect(formVersionsDetails).not.toHaveAttribute('open');
  await formVersionsDetails.locator('summary').click();
  await editor.getByLabel('技能 1 版本', { exact: true }).selectOption({ value: '111' });
  await editor.getByLabel('宝具版本', { exact: true }).selectOption({ value: '222' });
  await memberPage(page, '其它');
  await setSlider(editor, '固定基础 ATK', '0');
  await setSlider(editor, '固定基础 HP', '12345');
  await memberPage(page, '纹章与星图');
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
  expect(data.fgaa_chaldea.formation.slots[4]).toMatchObject({
    svtId: 504500,
    lv: 90,
    bondLv: 16,
    skillLvs: [10, 10, 10],
    appendLvs: [null, 10, null, null, 10],
    classBoardSquares: [1, 2],
    skillIds: [111, null, null],
    tdId: 222,
    atkFou: null,
    fixedAtk: 0,
    fixedHp: 12345,
  });
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  await memberPage(page, '从者');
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
  await memberPage(page, '其它');
  await expect(editor.getByRole('slider', { name: '固定基础 HP', exact: true })).toHaveValue('12345');
  await setSlider(editor, '固定基础 HP', '');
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
  await memberPage(page, '从者');
  const formVersionsDetails = editor.getByTestId('formation-form-versions-details');
  await expect(formVersionsDetails).not.toHaveAttribute('open');
  await formVersionsDetails.locator('summary').click();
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
  await memberPage(page, '从者');
  await formVersionsDetails.locator('summary').click();
  await expect(form).toHaveValue('505700');
  await expect(skill).toHaveValue('555');
});

test('mobile quest selection requires an explicit phase and right click cancels a draft', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Install quest variant probe + ready boot status mocks before navigation so automatic probing works before and after reload
  await page.addInitScript(() => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        transformCallback: () => 0,
        convertFileSrc: (path: string) => path,
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === 'chaldea_data_status') {
            return {
              phase: 'ready',
              ready: true,
              hasCache: true,
              dataVersion: 1792854400,
              updatedUtc: '2026-12-26T00:00:00Z',
              progress: 1,
              completedFiles: 1,
              totalFiles: 1,
              currentFile: '',
              detail: 'ready',
              error: null,
              mirrorCn: true,
              atlasMirrorCn: true,
              servantCount: 3,
              ceCount: 1,
              itemCount: 2,
              mcCount: 1,
              ccCount: 1,
              cacheSizeBytes: 4096,
            };
          }
          if (cmd === 'automation_component_status') {
            return {
              componentId: 'fgaa-automation-core',
              state: 'ready',
              platform: 'windows',
              arch: 'x86_64',
              targetVersion: '6.1.0',
              maaVersion: '6.1.0',
              ocrRevision: 'v4',
              installedVersion: '6.1.0',
              previousVersion: null,
              canRollback: false,
              maaDir: null,
              ocrResourceDir: null,
              downloadTotalBytes: 0,
              installedDiskBytes: 0,
              maaLoaded: true,
              maaLoadedVersion: '6.1.0',
              requiresRestart: false,
              activeRouteLabel: null,
              activeRouteThirdParty: false,
              missingFiles: [],
              corruptFiles: [],
              lastError: null,
              failures: [],
              accelerator: { mode: 'auto', proxyProvider: 'gh_proxy', customUrl: '' },
              hasResumableCache: false,
            };
          }
          if (cmd === 'chaldea_get_wiki_index' || cmd === 'chaldea_get_wiki_section') {
            return {
              dataVersion: 1792854400,
              updatedUtc: '2026-12-26T00:00:00Z',
              atlasMirrorCn: true,
              servants: [],
              craftEssences: [],
              items: [],
              mysticCodes: [],
              commandCodes: [],
              traitCatalog: [],
              enemies: [],
            };
          }
          if (cmd === 'chaldea_fetch_quest_phase') {
            return { enemyHashes: ['variant-one', 'variant-two'] };
          }
          if (cmd === 'chaldea_query_catalog') {
            const resp = await fetch('/api/chaldea/catalog', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(args?.query ?? {}),
            });
            return resp.json();
          }
          return null;
        },
      },
    });
  });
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
  const enemyVariantSelect = page.getByLabel('敌人版本', { exact: true });
  await expect(enemyVariantSelect).toBeVisible();
  await expect(enemyVariantSelect).toBeEnabled();
  await expect(enemyVariantSelect).toHaveValue('');
  await enemyVariantSelect.selectOption('variant-two');
  expect((await saved(page)).fgaa_chaldea.quest.enemyHash).toBe('variant-two');
  await page.reload();
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await expect(enemyVariantSelect).toBeVisible();
  await expect(enemyVariantSelect).toHaveValue('variant-two');
  await page.getByLabel('关卡阶段', { exact: true }).selectOption('1');
  expect((await saved(page)).fgaa_chaldea.quest.enemyHash).toBeUndefined();
  await expect(enemyVariantSelect).toBeEnabled();
  await enemyVariantSelect.selectOption('variant-one');
  await page.getByLabel('游戏区服', { exact: true }).selectOption('jp');
  expect((await saved(page)).fgaa_chaldea.quest.enemyHash).toBeUndefined();
});

test('Grand extra equipment has independent picker drafts and survives saving and cancelling', async ({ page }) => {
  await openConfig(page);
  await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'编队',exact:true});
  await memberPage(page, '礼装');
  await setChoice(editor, '设为冠位从者（3 礼装）', '是');
  await expect(editor.locator('.formation-anchor-extra-ces')).toBeVisible();
  await setChoice(editor, '冠位羁绊礼装技能转换', '是');
  for(const kind of ['羁绊礼装','奖励礼装']) {
    await editor.getByRole('button',{name:new RegExp('^'+kind+'：')}).click();
    const picker=page.getByRole('dialog',{name:'概念礼装',exact:true});
    await picker.getByRole('option',{name:/万华镜/}).click();
    await picker.getByRole('button',{name:'确认选择',exact:true}).click();
    await expect(editor.getByRole('slider',{name:kind+'等级',exact:true})).toHaveValue('20');
    await setSlider(editor, kind+'等级', '80');
    await setChoice(editor, kind+'满破', '是');
  }
  await editor.getByRole('button',{name:/^羁绊礼装：/}).click();
  await page.getByRole('dialog',{name:'概念礼装',exact:true}).getByRole('button',{name:'清空',exact:true}).click();
  await page.keyboard.press('Escape');
  await expect(editor.getByRole('button',{name:/^羁绊礼装：/})).toContainText('万华镜');
  await editor.getByRole('button',{name:'保存编队',exact:true}).click();
  const first=await saved(page);
  expect(first.fgaa_chaldea.formation.slots[0]).toMatchObject({grandSvt:true,grandBondEquipSkillChange:true,bondEquip:{id:9400340,level:80,limitBreak:true},rewardEquip:{id:9400340,level:80,limitBreak:true}});
  await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
  await memberPage(page, '礼装');
  await expect(editor.getByRole('slider',{name:'羁绊礼装等级',exact:true})).toHaveValue('80');
  await setChoice(editor, '设为冠位从者（3 礼装）', '否');
  await cancelFormation(page);
  expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('class board selection and statistics survive save while cancelling preserves the original',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true});
 await editor.getByRole('button',{name:'选择位置 1 的从者',exact:true}).click();await editor.locator('.formation-member-choice').click();
 const picker=page.getByRole('dialog',{name:'从者',exact:true});await picker.getByRole('option',{name:/阿尔托莉雅/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 await memberPage(page, '纹章与星图');
 const boardsCard = editor.getByTestId('formation-class-boards-card');
 const boardsDetails = editor.getByTestId('formation-class-boards-details');
 await expect(boardsDetails).not.toHaveAttribute('open');
 await boardsDetails.locator('summary').click();
 const ordinary=editor.getByRole('region',{name:'普通刻痕',exact:true});
 await expect(ordinary.getByRole('checkbox').first()).toBeChecked();
 await setSlider(editor, '从者羁绊总等级', '123');
 await editor.getByRole('button',{name:'保存编队',exact:true}).click();
 const first=await saved(page);expect(first.fgaa_chaldea.formation.slots[0]).toMatchObject({classBoardSquares:[1,2],classStatistics:[{classId:5,type:2,typeVal:123}]});
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '纹章与星图');
 await boardsDetails.locator('summary').click();
 await expect(editor.getByRole('slider',{name:'从者羁绊总等级',exact:true})).toHaveValue('123');
 await boardsCard.getByRole('button',{name:'全部清空',exact:true}).first().click();await cancelFormation(page);
 expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('extra passive picks save and hidden rules remain visible without automatic activation',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true});await editor.getByRole('button',{name:'选择位置 1 的从者',exact:true}).click();await editor.locator('.formation-member-choice').click();
 const picker=page.getByRole('dialog',{name:'从者',exact:true});await picker.getByRole('option',{name:/阿尔托莉雅/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 const section=editor.locator('details').filter({hasText:'从者额外被动'});
 await memberPage(page, '其它');await section.locator('summary').click();await expect(section.getByRole('checkbox',{name:/历史隐藏技能/})).toBeDisabled();
 await section.getByRole('button',{name:'全部启用',exact:true}).click();await editor.getByRole('button',{name:'保存编队',exact:true}).click();
 const first=await saved(page);expect(first.fgaa_chaldea.formation.slots[0].extraPassiveIds).toEqual([940474]);
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '其它');await section.locator('summary').click();
 await expect(section.getByRole('checkbox',{name:/活动被动测试/})).toBeChecked();await section.getByRole('button',{name:'全部清空',exact:true}).click();
 await cancelFormation(page);expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('allowed event skills switch within groups and preserve saved drafts on cancel',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true});await editor.getByRole('button',{name:'选择位置 1 的从者',exact:true}).click();await editor.locator('.formation-member-choice').click();
 const picker=page.getByRole('dialog',{name:'从者',exact:true});await picker.getByRole('option',{name:/阿尔托莉雅/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 const section=editor.locator('.formation-allowed-skills');await memberPage(page, '其它');await section.locator('summary').click();
 await section.locator('input[value="940382"]').check();await section.locator('input[value="940383"]').check();
 await expect(section.locator('input[value="940382"]')).not.toBeChecked();
 await editor.getByRole('button',{name:'保存编队',exact:true}).click();const first=await saved(page);
 expect(first.fgaa_chaldea.formation.slots[0].allowedExtraSkillIds).toEqual([940383]);
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '其它');await section.locator('summary').click();
 await expect(section.locator('input[value="940383"]')).toBeChecked();await section.getByRole('button',{name:'全部清空',exact:true}).click();
 await cancelFormation(page);expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('custom passive picker uses grid search filters and preserves levels through save and cancel',async({page})=>{
 await openConfig(page);await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编队',exact:true}),section=editor.locator('.formation-custom-passives');
 await memberPage(page, '其它');await section.locator('summary').click();await section.getByRole('button',{name:'选择自定义技能',exact:true}).click();
 const picker=page.getByRole('dialog',{name:'技能',exact:true});
 await picker.getByRole('button',{name:'筛选',exact:true}).click();await picker.getByLabel('技能类型',{exact:true}).selectOption('active');
 await picker.getByLabel('搜索名称或 ID',{exact:true}).fill('5150');await expect(picker.locator('.fgaa-catalog-grid')).toBeVisible();
 await picker.getByRole('option',{name:/自定义攻击力测试/}).click();await picker.getByRole('button',{name:'确认选择',exact:true}).click();
 await expect(section.getByRole('slider',{name:'自定义攻击力测试 等级',exact:true})).toHaveAttribute('data-empty', 'true');
 await setSlider(section, '自定义攻击力测试 等级', '10');await editor.getByRole('button',{name:'保存编队',exact:true}).click();
 const first=await saved(page);expect(first.fgaa_chaldea.formation.slots[0].customPassives).toEqual([{id:5150,level:10}]);
 await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();await memberPage(page, '其它');await section.locator('summary').click();
 await expect(section.getByRole('slider',{name:'自定义攻击力测试 等级',exact:true})).toHaveValue('10');await section.getByRole('button',{name:'全部清空',exact:true}).click();
 await cancelFormation(page);expect((await saved(page)).fgaa_chaldea.formation).toEqual(first.fgaa_chaldea.formation);
});

test('member 3-column workspace preserves attributes equipment and cards across slot rail switching', async ({ page }) => {
  await openConfig(page);
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编队', exact: true });
  await editor.getByRole('button', { name: '选择位置 1 的从者', exact: true }).click();
  await expect(editor.locator('.formation-team')).toHaveCount(0);
  await editor.locator('.formation-member-choice').click();
  const picker = page.getByRole('dialog', { name: '从者', exact: true });
  await picker.getByRole('option', { name: /阿尔托莉雅/ }).click();
  await picker.getByRole('button', { name: '确认选择', exact: true }).click();
  await expect(editor.getByRole('slider', { name: '从者等级', exact: true })).toHaveValue('90');
  await expect(editor.getByRole('slider', { name: '技能 1 等级', exact: true })).toHaveValue('10');
  await editor.getByRole('tab', { name: '礼装', exact: true }).click();
  await editor.getByRole('button', { name: /概念礼装 ·/ }).click();
  const ce = page.getByRole('dialog', { name: '概念礼装', exact: true });
  await ce.getByRole('option', { name: /万华镜/ }).click();
  await ce.getByRole('button', { name: '确认选择', exact: true }).click();
  await expect(editor.getByRole('slider', { name: '礼装等级', exact: true })).toHaveValue('20');
  await setSlider(editor, '礼装等级', '80');
  await editor.getByRole('tab', { name: '纹章与星图', exact: true }).click();
  await editor.getByRole('button', { name: '全部不装备纹章', exact: true }).click();
  // Quick-switch to slot 2 and back to slot 1 via the left 6-slot rail
  await editor.locator('.formation-slot-rail button').nth(1).click();
  await editor.locator('.formation-slot-rail button').nth(0).click();
  await editor.getByRole('tab', { name: '从者', exact: true }).click();
  await expect(editor.getByRole('slider', { name: '从者等级', exact: true })).toHaveValue('90');
  await page.screenshot({ path: 'test-results/formation-member-pages.png' });
  await page.keyboard.press('Escape');
  await expect(editor.locator('.formation-team')).toBeVisible();
  await editor.getByRole('button', { name: '保存编队', exact: true }).click();
  expect((await saved(page)).fgaa_chaldea.formation.slots[0]).toMatchObject({
    svtId: 504500,
    lv: 90,
    skillLvs: [10, 10, 10],
    appendLvs: [null, 10, null, null, 10],
    classBoardSquares: [1, 2],
    ceId: 9400340,
    ceLv: 80,
    commandCodeIds: [0, 0, 0, 0, 0],
  });
});

test('member 3-column editor fits Android landscape 844x390 and 780x360 with zero overflow and returns cleanly', async ({ page }) => {
  await page.setViewportSize({width:844,height:390});
  await openConfig(page);
  await page.getByRole('button',{name:'全屏编辑编队',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'编队',exact:true});
  await expect(editor.locator('.formation-team')).toBeVisible();
  await page.screenshot({path:'test-results/formation-overview-landscape.png'});
  await editor.getByRole('button',{name:'选择位置 1 的礼装',exact:true}).click();
  await expect(editor.locator('.formation-member-tabs button[aria-current=page]')).toHaveText('礼装');
  const railBox = await editor.locator('.formation-slot-rail').boundingBox();
  const anchorBox = await editor.locator('.formation-anchor-pane').boundingBox();
  const configBox = await editor.locator('.formation-config-pane').boundingBox();
  expect(railBox!.x).toBeLessThan(anchorBox!.x);
  expect(anchorBox!.x).toBeLessThan(configBox!.x);
  expect(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth)).toBe(true);
  await page.screenshot({path:'test-results/formation-member-landscape-844.png'});

  // Toggle Grand 3-CE in middle anchor pane & verify zero-IME sliders at 844x390
  await expect(editor.locator('input[type="number"], input[type="text"]')).toHaveCount(0);
  await editor.locator('.formation-grand-chip').click();
  await expect(editor.locator('.formation-anchor-extra-ces')).toBeVisible();
  await page.screenshot({path:'test-results/formation-member-landscape-grand.png'});
  await editor.getByRole('tab', { name: '从者', exact: true }).click();
  await page.screenshot({path:'test-results/formation-member-landscape-servant.png'});
  await editor.getByRole('tab', { name: '礼装', exact: true }).click();
  await editor.locator('.formation-grand-chip').click();

  await page.setViewportSize({width:780,height:360});
  const bounds=await editor.boundingBox();
  expect(bounds).toEqual({x:0,y:0,width:780,height:360});
  expect(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth)).toBe(true);
  await editor.getByRole('button',{name:/概念礼装 ·/}).click();
  await page.keyboard.press('Escape');
  await expect(editor.locator('.formation-member-tabs')).toBeVisible();
  await editor.getByRole('tab',{name:'纹章与星图',exact:true}).click();
  await page.screenshot({path:'test-results/formation-member-mobile.png'});
  await editor.click({button:'right',position:{x:5,y:100}});
  await expect(editor.locator('.formation-team')).toBeVisible();

  // FGO-style pointer drag-to-swap moves support slot without any toggle button
  const srcCard = editor.locator('article[data-slot-index="2"] .formation-portrait');
  const dstCard = editor.locator('article[data-slot-index="0"] .formation-portrait');
  const srcBox = (await srcCard.boundingBox())!;
  const dstBox = (await dstCard.boundingBox())!;
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dstBox.x + dstBox.width / 2, dstBox.y + dstBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(editor.locator('article[data-support=true]')).toContainText('位置 1');

  // Android portrait 390x844 graceful stacked layout with zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(editor.locator('.formation-team')).toBeVisible();
  expect(await editor.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await editor.locator('.formation-position').first().click();
  await expect(editor.locator('.formation-slot-rail')).toBeVisible();
  await expect(editor.locator('.formation-member-tabs')).toBeVisible();
  expect(await editor.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/formation-member-portrait.png' });
});

test('populated 6-servant Grand party renders portraits, avatars, and CEs cleanly across landscape, portrait, and desktop', async ({ page }) => {
  const makePortrait = (bg1: string, bg2: string, hair: string, label: string) =>
    `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 148 375"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="148" height="375" fill="url(#g)"/><circle cx="74" cy="96" r="44" fill="${hair}"/><circle cx="74" cy="108" r="32" fill="#fde7d8"/><circle cx="63" cy="106" r="4" fill="#1e293b"/><circle cx="85" cy="106" r="4" fill="#1e293b"/><path d="M22 375 C26 215, 42 162, 74 162 C106 162, 122 215, 126 375 Z" fill="${hair}" opacity="0.88"/><text x="74" y="250" text-anchor="middle" fill="#ffffff" font-size="14" font-family="sans-serif" opacity="0.72">${label}</text></svg>`,
    )}`;
  const makeFace = (bg: string, hair: string) =>
    `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" fill="${bg}"/><circle cx="64" cy="54" r="40" fill="${hair}"/><circle cx="64" cy="64" r="29" fill="#fde7d8"/><circle cx="53" cy="62" r="4" fill="#1e293b"/><circle cx="75" cy="62" r="4" fill="#1e293b"/><path d="M56 76 Q64 82 72 76" stroke="#b45309" stroke-width="2.5" fill="none" stroke-linecap="round"/><path d="M22 128 C28 96, 44 90, 64 90 C84 90, 100 96, 106 128 Z" fill="${hair}" opacity="0.9"/></svg>`,
    )}`;
  const makeCe = (bg1: string, bg2: string, accent: string) =>
    `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 46"><defs><linearGradient id="c" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs><rect width="128" height="46" fill="url(#c)"/><circle cx="30" cy="23" r="14" fill="${accent}" opacity="0.85"/><rect x="52" y="14" width="60" height="6" rx="3" fill="#ffffff" opacity="0.45"/><rect x="52" y="25" width="42" height="5" rx="2.5" fill="#ffffff" opacity="0.3"/></svg>`,
    )}`;

  const servants = [
    { id: 704000, name: '摩根', rarity: 5, cost: 16, classId: 7, classIcon: '/fga/support/berserker.png', cards: [1, 2, 2, 2, 3], icon: makeFace('#312e81', '#cbd5e1'), narrowFigure: makePortrait('#312e81', '#0f172a', '#cbd5e1', 'MORGAN') },
    { id: 604200, name: '光之高扬斯卡娅', rarity: 5, cost: 16, classId: 6, classIcon: '/fga/support/assassin.png', cards: [1, 2, 2, 3, 3], icon: makeFace('#881337', '#f472b6'), narrowFigure: makePortrait('#881337', '#1f2937', '#f472b6', 'KOYAN') },
    { id: 504500, name: '阿尔托莉雅·卡斯特', rarity: 5, cost: 16, classId: 5, classIcon: '/fga/support/caster.png', cards: [1, 1, 1, 2, 3], icon: makeFace('#1d4ed8', '#facc15'), narrowFigure: makePortrait('#1d4ed8', '#0f172a', '#facc15', 'CASTORIA') },
    { id: 2800100, name: '奥伯龙', rarity: 5, cost: 16, classId: 28, classIcon: '/fga/support/extra.png', cards: [1, 1, 2, 2, 3], icon: makeFace('#1e3a8a', '#93c5fd'), narrowFigure: makePortrait('#1e3a8a', '#111827', '#93c5fd', 'OBERON') },
    { id: 304800, name: '妖精骑士兰斯洛特', rarity: 5, cost: 16, classId: 3, classIcon: '/fga/support/lancer.png', cards: [1, 2, 2, 3, 3], icon: makeFace('#0f766e', '#e2e8f0'), narrowFigure: makePortrait('#0f766e', '#0f172a', '#e2e8f0', 'MELUSINE') },
    { id: 200200, name: '吉尔伽美什', rarity: 5, cost: 16, classId: 2, classIcon: '/fga/support/archer.png', cards: [1, 1, 2, 2, 3], icon: makeFace('#92400e', '#fbbf24'), narrowFigure: makePortrait('#92400e', '#1c1917', '#fbbf24', 'GILGAMESH') },
  ];
  const ces = [
    { id: 9400340, name: '黑之圣杯', cost: 12, icon: makeCe('#450a0a', '#7f1d1d', '#ef4444'), equipFace: makeCe('#450a0a', '#7f1d1d', '#ef4444') },
    { id: 9400341, name: '冬之女王的羁绊', cost: 9, icon: makeCe('#312e81', '#1e1b4b', '#818cf8'), equipFace: makeCe('#312e81', '#1e1b4b', '#818cf8') },
    { id: 9400342, name: '迦勒底午茶时光', cost: 12, icon: makeCe('#78350f', '#451a03', '#f59e0b'), equipFace: makeCe('#78350f', '#451a03', '#f59e0b') },
    { id: 9400343, name: '万华镜', cost: 12, icon: makeCe('#064e3b', '#022c22', '#34d399'), equipFace: makeCe('#064e3b', '#022c22', '#34d399') },
    { id: 9400344, name: '迦勒底午餐时光', cost: 12, icon: makeCe('#1e3a8a', '#172554', '#60a5fa'), equipFace: makeCe('#1e3a8a', '#172554', '#60a5fa') },
  ];
  const mysticCodes = [
    { id: 10, name: '决战用迦勒底制服', icon: makeFace('#0f172a', '#38bdf8'), masterFace: makeFace('#0f172a', '#38bdf8') },
  ];

  await page.route('**/api/chaldea/catalog', (route) => {
    const q = route.request().postDataJSON() as { kind: string; region: string; ids?: number[] };
    const pool = q.kind === 'servant' ? servants : q.kind === 'craftEssence' ? ces : q.kind === 'mysticCode' ? mysticCodes : [];
    const entries = pool
      .filter((r) => !q.ids || q.ids.includes(r.id))
      .map((r) => ({ originalName: r.name, translated: true, aliases: [], ...r }));
    return route.fulfill({
      json: { kind: q.kind, region: q.region, dataVersion: 1792854400, entries, total: entries.length, offset: 0, nextOffset: null, facets: {}, missingIds: [] },
    });
  });

  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const makeSlot = (svtId: number, ceId: number, lv: number, tdLv: number, ceLv: number, mlb: boolean, extra?: Record<string, unknown>) => ({
    svtId, ceId, lv, limitCount: 4, tdLv, atkFou: 1000, hpFou: 1000, ceLv, ceLimitBreak: mlb, bondLv: 10,
    skillLvs: [10, 10, 10], skillIds: [null, null, null], tdId: null,
    appendLvs: [null, 10, null, null, 10], cardStrengthens: [null, null, null, null, null],
    commandCodeIds: [null, null, null, null, null],
    customPassives: [], allowedExtraSkillIds: [], extraPassiveIds: [], classBoardSquares: [], grandClassBoardSquares: [], classStatistics: [],
    transformId: null, fixedAtk: null, fixedHp: null, grandSvt: false, grandBondEquipSkillChange: false, bondEquip: null, rewardEquip: null,
    ...extra,
  });
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'full-party.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      autoskill_name: '六人冠位周回',
      autoskill_cmd: 'a1',
      fgaa_chaldea: {
        version: 1,
        region: 'cn',
        formation: {
          version: 1,
          supportSlot: 2,
          mysticCode: { id: 10, level: 10 },
          slots: [
            makeSlot(704000, 9400340, 120, 5, 100, true, {
              grandSvt: true,
              grandBondEquipSkillChange: true,
              bondEquip: { id: 9400341, level: 80, limitBreak: true },
              rewardEquip: { id: 9400342, level: 20, limitBreak: true },
            }),
            makeSlot(604200, 9400342, 90, 1, 20, true),
            makeSlot(504500, 9400344, 90, 2, 100, true),
            makeSlot(2800100, 9400343, 90, 1, 20, false),
            makeSlot(304800, 9400340, 100, 3, 100, true),
            makeSlot(200200, 9400343, 90, 2, 20, false),
          ],
        },
      },
    })),
  });

  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编队', exact: true });
  await expect(editor.locator('.fgo-party-portrait-img')).toHaveCount(6);
  await expect(editor.locator('.formation-equip img')).toHaveCount(6);
  await expect(editor.locator('.fgo-master-bar-avatar')).toBeVisible();
  await editor.evaluate(async (root) => {
    await Promise.all(
      Array.from(root.querySelectorAll('img')).map((img) =>
        img.complete ? img.decode().catch(() => {}) : new Promise((r) => { img.onload = img.onerror = r; }),
      ),
    );
  });
  await page.screenshot({ path: 'test-results/formation-populated-overview-landscape.png' });

  await editor.locator('.formation-position').first().click();
  await expect(editor.locator('.formation-rail-avatar')).toHaveCount(6);
  await expect(editor.locator('.formation-anchor-extra-ces')).toBeVisible();
  await page.screenshot({ path: 'test-results/formation-populated-member-landscape-servant.png' });

  await editor.getByRole('tab', { name: '礼装', exact: true }).click();
  await page.screenshot({ path: 'test-results/formation-populated-member-landscape-grand.png' });

  // Portrait 390x844 — Member Detail (with 6 full-bleed servant avatars + Grand 3-CE)
  await page.setViewportSize({ width: 390, height: 844 });
  await editor.getByRole('tab', { name: '从者', exact: true }).click();
  expect(await editor.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/formation-populated-member-portrait.png' });

  // Portrait 390x844 — Overview 3x2
  await editor.getByRole('button', { name: '返回编队', exact: true }).click();
  await expect(editor.locator('.formation-team')).toBeVisible();
  expect(await editor.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/formation-populated-overview-portrait.png' });

  // Desktop 1360x900 — Member Detail
  await page.setViewportSize({ width: 1360, height: 900 });
  await editor.locator('.formation-position').first().click();
  await page.screenshot({ path: 'test-results/formation-populated-member-desktop.png' });
});
