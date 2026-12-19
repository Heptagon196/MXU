import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { installRealFgaParser } from './realFgaParser';

test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('failure.png') });
});

// Uses the built Dart module and an unmodified downloaded Chaldea dataset.
// Only transport is local; neither catalog nor simulation messages are mocked.
test('real embedded Chaldea prepares, simulates and imports a reviewed configuration', async ({ page }) => {
  test.skip(!process.env.FGAA_CHALDEA_DATA, 'Requires a downloaded Chaldea game directory');
  test.setTimeout(240000);
  page.setDefaultTimeout(15000);
  await installRealFgaParser(page);
  const directory = resolve(process.env.FGAA_CHALDEA_DATA!);
  let files = 0;
  page.on('pageerror', error => console.log('Module error:', error.message));
  page.on('requestfailed', request => console.log('Request failed:', request.url(), request.failure()?.errorText));
  await page.route(/^https:\/\/data(?:-cn)?\.chaldea\.center\//, async route => {
    const filename = basename(new URL(route.request().url()).pathname);
    const path = resolve(directory, filename);
    if (!filename.endsWith('.json') || !existsSync(path)) return route.continue();
    files++;
    if (files % 20 === 0) console.log('Real dataset files served:', files);
    await route.fulfill({ path, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' } });
  });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');
  await expect(page.locator('iframe[title="Chaldea"]')).toBeAttached({ timeout: 60000 });
  const servant = await page.evaluate(async () => {
    // Read-only catalog requests can be retried while startup loads the dataset.
    return new Promise<any>((resolve, reject) => {
      const id = crypto.randomUUID();
      const target = document.querySelector<HTMLIFrameElement>('iframe[title="Chaldea"]')!.contentWindow!;
      const send = () => target.postMessage(JSON.stringify({ type: 'fgaa.chaldea.catalog', version: 1, id,
        query: { kind: 'servant', region: 'jp', ids: [406000] } }), location.origin);
      const listener = (event: MessageEvent) => {
        if (event.source !== target || event.origin !== location.origin || typeof event.data !== 'string') return;
        let data; try { data = JSON.parse(event.data); } catch { return; }
        if (data.id !== id || !data.result?.entries?.length) return;
        clearInterval(interval); clearTimeout(timeout); removeEventListener('message', listener);
        resolve(data.result.entries[0]);
      };
      const interval = setInterval(send, 1000);
      const timeout = setTimeout(() => { clearInterval(interval); removeEventListener('message', listener); reject(Error('Real dataset not ready')); }, 180000);
      addEventListener('message', listener); send();
    });
  });
  expect(files).toBeGreaterThan(10);
  expect(servant.id).toBe(406000);
  const slot = { svtId: 406000, ceId: null, lv: 90, limitCount: 4, tdLv: 1, atkFou: 1000, hpFou: 1000, bondLv: 5,
    ceLv: null, ceLimitBreak: null, commandCodeIds: [0,0,0,0,0], skillLvs: [10,10,10], appendLvs: [0,0,0,0,0], cardStrengthens: [0,0,0,0,0],
    skillIds: [1,2,3].map(n => servant.skillChoices.find((s:any) => s.slot === n).id), tdId: servant.npChoices[0].id };
  const configuration = { autoskill_name: '真实模块验收', autoskill_cmd: '0', fgaa_chaldea: {
    version: 1, region: 'jp', quest: { id: 93050101, phase: 3, enemyHash: '1_0900_8b35851' }, formation: { version: 1, supportSlot: 0,
      slots: [slot, ...Array.from({ length: 5 }, () => ({ ...slot, svtId: null }))], mysticCode: { id: null, level: null } } } };
  const states: any[] = [];
  await page.exposeFunction('recordSimulation', (value: unknown) => states.push(value));
  await page.evaluate(() => addEventListener('message', event => {
    const target = document.querySelector<HTMLIFrameElement>('iframe[title="Chaldea"]')!.contentWindow;
    if (event.source !== target || event.origin !== location.origin || typeof event.data !== 'string') return;
    let data; try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === 'fgaa.chaldea.simulation.result') (window as any).recordSimulation(data);
  }));
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({ name: 'real.fga', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(configuration)) });
  await page.getByRole('button', { name: '读取敌人版本', exact: true }).click();
  await expect.poll(() => states.some(value => value.result?.enemyHashes?.includes('1_0900_8b35851'))).toBe(true);
  await expect(page.getByLabel('敌人版本', { exact: true })).toHaveValue('1_0900_8b35851');
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  await page.getByRole('button', { name: '战斗模拟', exact: true }).click();
  const panel = page.getByRole('dialog', { name: '战斗模拟', exact: true });
  await panel.getByRole('button', { name: '检查资料并准备快照', exact: true }).click();
  await expect(panel.getByLabel('已检查并确认以上条件适用于这次模拟', { exact: true })).toBeVisible({ timeout: 30000 });
  await panel.getByLabel('已检查并确认以上条件适用于这次模拟', { exact: true }).check();
  await panel.getByRole('button', { name: '从技能计划开始模拟', exact: true }).click();
  await expect(panel.getByText('按顺序选择 3 张普通卡，其中 0 张放在宝具前', { exact: true })).toBeVisible();
  for (const name of ['位置 1 · 卡 5 · Buster', '位置 1 · 卡 3 · Arts', '位置 1 · 卡 4 · Arts']) {
    await panel.getByRole('button', { name, exact: true }).click();
  }
  await panel.getByRole('button', { name: '按此选卡继续', exact: true }).click();
  await expect(panel.getByText(/计划已执行完/)).toBeVisible();
  const result = states.findLast(value => value.result?.trace?.length)?.result;
  expect(result.failed).toBe(false);
  expect(result.enemies[0].hp).toBe(1561);
  expect(result.allies[0].np).toBe(2130);
  expect(result.stars).toBeCloseTo(10.396, 5);
  await panel.getByLabel('已检查指令和转换限制；创建新配置，保留原配置', { exact: true }).check();
  await expect(panel.getByLabel('已检查指令和转换限制；创建新配置，保留原配置', { exact: true })).toBeChecked();
  await expect(panel.getByLabel('已检查指令和转换限制；创建新配置，保留原配置', { exact: true })
    .locator('xpath=following-sibling::span')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await page.screenshot({ path: 'test-results/simulation-real.png' });
  await panel.getByRole('button', { name: '创建转换后的新配置', exact: true }).click();
  await page.getByRole('button', { name: '保存配置库', exact: true }).click();
  const library = await page.evaluate(() => JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!));
  expect(library.entries).toHaveLength(2);
  for (const entry of library.entries) {
    expect(entry.data.autoskill_cmd).toBe('0');
    expect(entry.data.fgaa_chaldea).toEqual(configuration.fgaa_chaldea);
  }
  console.log(JSON.stringify({ files, hp: result.enemies[0].hp, np: result.allies[0].np, stars: result.stars }));
});
