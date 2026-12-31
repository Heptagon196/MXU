import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import zh from '../src/i18n/locales/fgaa-zh-CN';

test('navigation task uses catalog picker and explicit phase with server isolation', async ({ page }) => {
  const flatten = (value: object, prefix = '', output: Record<string,string> = {}) => {
    for (const [key,item] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      if (typeof item === 'string') output[name] = item; else flatten(item,name,output);
    }
    return output;
  };
  const pi = createFgaInterface(); pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  await page.route('**/api/interface', route => route.fulfill({ json: {
    interface: pi, translations: { zh_cn: flatten(zh) }, basePath: '', dataPath: '/fixture-data',
  } }));
  await page.route('**/i18n/zh-CN.json', route => route.fulfill({ json: flatten(zh) }));
  await page.route('**/api/config', route => route.fulfill({ status: 404 }));
  await page.route('**/api/chaldea/catalog', route => {
    const q = route.request().postDataJSON() as { kind: string; region: string; ids?: number[]; search?: string };
    const row = { id: 93000001, name: '宅邸残迹', originalName: '屋敷跡', translated: true, aliases: [], icon: null, phases: [1, 2, 3] };
    const entries = (!q.ids || q.ids.includes(row.id)) && (!q.search || row.name.includes(q.search)) ? [row] : [];
    return route.fulfill({
      json: {
        kind: q.kind,
        region: q.region,
        dataVersion: 1792854400,
        entries,
        total: entries.length,
        offset: 0,
        nextOffset: null,
        facets: {},
        missingIds: [],
      },
    });
  });
  await page.addInitScript(() => localStorage.setItem('mxu-language','zh-CN'));
  await page.goto('/');
  await page.getByRole('button',{ name:'跳过（DEV）',exact:true }).click();
  // H-P0-1: Fresh launch pre-populates a Battle task, so open Add Task Panel first
  await expect(page.getByRole('group', { name: '刷本运行参数', exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: '添加任务', exact: true }).click();
  await page.getByRole('button',{ name:'定位关卡',exact:true }).click();
  const panel = page.getByRole('group',{ name:'定位关卡',exact:true });
  await panel.getByRole('button',{ name:'选择关卡',exact:true }).click();
  const picker = page.getByRole('dialog',{ name:'关卡',exact:true });
  await picker.getByLabel('搜索名称或 ID',{ exact:true }).fill('宅邸');
  await picker.getByRole('option').click();
  await picker.getByRole('button',{ name:'确认选择',exact:true }).click();
  await expect(panel.getByLabel('关卡阶段',{ exact:true })).toHaveValue('');
  await panel.getByLabel('关卡阶段',{ exact:true }).selectOption('3');
  await panel.getByRole('button',{ name:'选择关卡',exact:true }).click();
  await picker.getByRole('button',{ name:'清空',exact:true }).click();
  await page.keyboard.press('Escape');
  await expect(panel.getByLabel('关卡阶段',{ exact:true })).toHaveValue('3');
  await page.getByTestId('connection-server-select').click();
  await page.getByRole('button',{ name:'日服',exact:true }).click();
  await expect(panel.getByRole('alert')).toContainText('区服');
  await expect(panel.getByLabel('关卡阶段',{ exact:true })).toBeDisabled();
  await panel.getByRole('button',{ name:'选择关卡',exact:true }).click();
  await picker.getByRole('option').click();
  await picker.getByRole('button',{ name:'确认选择',exact:true }).click();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel.getByLabel('关卡阶段',{ exact:true })).toHaveValue('');
  await panel.getByLabel('关卡阶段',{ exact:true }).selectOption('3');
  await page.screenshot({ path:'../../.cache/phase2-navigation-task-ui.png' });
});
