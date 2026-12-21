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
  await page.routeWebSocket('**/api/ws', () => {});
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
  await page.addInitScript((isAndroid) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    if (isAndroid) {
      Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
    }
    localStorage.setItem(
      'mxu-config-FGAA',
      JSON.stringify({
        version: '1.0',
        instances: [{ id: 'layout-fixture', name: '配置 1', tasks: [] }],
        settings: { language: 'zh-CN', onboardingCompleted: true },
        lastActiveInstanceId: 'layout-fixture',
      }),
    );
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
  }, android);
  await page.goto('/');
    if (android) {
      await page.getByRole('tab', { name: '任务', exact: true }).click();
      const mobilePanel = page.getByTestId('android-automation');
      await expect(mobilePanel).toBeVisible();
      const mobileBounds = (await mobilePanel.boundingBox())!;
      expect(mobileBounds.y + mobileBounds.height).toBeLessThanOrEqual(height + 1);
      await page.screenshot({ path: `test-results/information-height-${height}-${android}.png` });
      return;
    }

    const panel = page.locator('.fgaa-information-panel');
    await expect(panel).toBeVisible();
    const panelBounds = (await panel.boundingBox())!;
    expect(panelBounds.y + panelBounds.height).toBeLessThanOrEqual(height + 1);
    if (height < 720) {
      await panel.getByRole('button', { name: '折叠上方面板', exact: true }).evaluate((el: HTMLElement) => el.click());
      await expect(panel.getByRole('button', { name: '展开上方面板', exact: true })).toBeVisible();
      await expect
        .poll(async () => (await page.locator('#inspector-device-panels').boundingBox())?.height ?? 0)
        .toBeLessThanOrEqual(1);
    }
    const logsBounds = (await panel.locator('#logs-panel').boundingBox())!;
    expect(logsBounds.y + logsBounds.height).toBeLessThanOrEqual(panelBounds.y + panelBounds.height + 1);
    expect(logsBounds.height).toBeGreaterThan(44);
    expect(await panel.evaluate(e => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `test-results/information-height-${height}-${android}.png` });
  });
}
