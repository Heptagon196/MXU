import { test, expect } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import zh from '../src/i18n/locales/fgaa-zh-CN';

for (const { height, android } of [{ height: 390, android: false }, { height: 594, android: false }, { height: 900, android: false }, { height: 594, android: true }]) {
  test(`information panel fits available height ${height}, android=${android}`, async ({ page }) => {
    await page.setViewportSize({ width: 1098, height });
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
    if (android) {
      await page.evaluate(() => Object.defineProperty(window, '__FGAA_ANDROID__', { value: true }));
      await page.getByRole('tab', { name: '全局设置', exact: true }).click();
      await page.getByRole('tab', { name: '自动化', exact: true }).click();
    }


    const panel = page.locator('.fgaa-information-panel');
    await expect(panel).toBeVisible();
    const panelBounds = (await panel.boundingBox())!;
    const logsBounds = (await panel.locator('#logs-panel').boundingBox())!;
    expect(panelBounds.y + panelBounds.height).toBeLessThanOrEqual(height + 1);
    expect(logsBounds.y + logsBounds.height).toBeLessThanOrEqual(panelBounds.y + panelBounds.height);
    expect(logsBounds.height).toBeGreaterThan(44);
    expect(await panel.evaluate(e => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `test-results/information-height-${height}-${android}.png` });
  });
}
