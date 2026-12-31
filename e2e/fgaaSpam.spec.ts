import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('FGA spam presets update all slots while preserving extension fields', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  const source = Array.from({ length: 6 }, (_, slot) => ({
    futureSlot: slot,
    np: { spam: 'None', waves: [4], futureNp: 'keep' },
    skills: Array.from({ length: 3 }, () => ({
      spam: 'None',
      target: 'Slot3',
      waves: [4],
      futureSkill: 'keep',
    })),
  }));
  await page
    .getByLabel('导入 .fga', { exact: true })
    .setInputFiles({
      name: 'spam.fga',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({ autoskill_name: '连发预设', spam_x: JSON.stringify(source) }),
      ),
    });
  await page.getByTestId('advanced-battle-strategy-toggle').click();
  await page.getByRole('button', { name: '技能与宝具连发', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '全部仅危险敌人', exact: true }).click();
  await expect(dialog.getByTestId('spam-slot-active-6')).toHaveText('4');
  await dialog.getByTestId('spam-slot-btn-6').click();
  const skill = dialog.getByRole('group', { name: '技能 1', exact: true });
  await expect(skill.getByLabel('触发条件', { exact: true })).toHaveValue('Danger');
  await expect(skill.getByLabel('技能目标', { exact: true })).toHaveValue('Self');
  await expect(skill.getByRole('checkbox', { name: '波次 3', exact: true })).toBeChecked();
  await expect(skill.getByRole('checkbox', { name: '波次 4', exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/fga-spam-mobile.png' });
  await dialog.getByRole('button', { name: '全部能放就放', exact: true }).click();
  await expect(skill.getByLabel('触发条件', { exact: true })).toHaveValue('Spam');
  await dialog.getByRole('button', { name: '全部关闭', exact: true }).click();
  await expect(skill.getByLabel('技能目标', { exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '返回', exact: true }).click();
  await page.getByTestId('battle-library-detail-more-btn').click();
  const pending = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出 .fga', exact: true }).click();
  const download = await pending;
  const config = JSON.parse(await readFile((await download.path())!, 'utf8'));
  const result = JSON.parse(config.spam_x);
  expect(result).toHaveLength(6);
  for (let slot = 0; slot < 6; slot++) {
    expect(result[slot].futureSlot).toBe(slot);
    expect(result[slot].np).toEqual({ spam: 'None', waves: [1, 2, 3], futureNp: 'keep' });
    for (const action of result[slot].skills)
      expect(action).toEqual({
        spam: 'None',
        target: 'Self',
        waves: [1, 2, 3],
        futureSkill: 'keep',
      });
  }
});
