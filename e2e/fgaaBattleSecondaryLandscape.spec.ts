import { test, expect, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import { emptyFormation } from '../src/fgaa/formation';
import zh from '../src/i18n/locales/fgaa-zh-CN';

const SCREENSHOT_DIR =
  'C:/Users/hepta/.gemini/antigravity/brain/1f42faf2-9126-4f90-8466-0cea755b6be7/scratch/landscape_verify';

const MOCK_LAPLACE_WORKER_JS = `
self.addEventListener('message', (event) => {
  const req = event.data || {};
  const id = req.id;
  const op = req.op;
  if (op === 'initKernel') {
    self.postMessage({ id, ok: true, result: { ready: true } });
    return;
  }
  if (op === 'createSession') {
    self.postMessage({
      id,
      ok: true,
      result: {
        sessionId: 'e2e-landscape-session',
        snapshot: {
          sessionId: 'e2e-landscape-session',
          snapshotId: 'snap-1',
          dataVersion: 1,
          questId: 93000001,
          questName: '横屏验证本',
          phase: 1,
          wave: 1,
          totalWaves: 3,
          turn: 1,
          stars: 24,
          commandSpells: 3,
          enemyRemaining: 3,
          enemyCounts: [3, 3, 3],
          failed: false,
          finished: false,
          won: false,
          fieldTraits: [{ id: 1, name: '阳照' }],
          fieldBuffs: [],
          recorder: [],
          uploadEligible: false,
          ineligibleReasons: [],
          frontline: [
            {
              instanceId: 'slot-1',
              svtId: 100100,
              name: '阿尔托莉雅',
              lv: 90,
              hp: 15150,
              maxHp: 15150,
              np: 10000,
              classId: 1,
              targeted: false,
              isSupport: false,
              skills: [
                { name: '领袖气质', cd: 0, available: true, targetMode: 'none' },
                { name: '魔力放出', cd: 0, available: true, targetMode: 'none' },
                { name: '光辉之路', cd: 0, available: true, targetMode: 'ally' },
              ],
              npInfo: { name: '誓约胜利之剑', cardType: 2 },
              buffs: [{ name: '攻击力提升', value: '20%', turns: 3 }],
              traits: [{ id: 100, name: '骑乘' }],
            },
            {
              instanceId: 'slot-2',
              svtId: 504500,
              name: '阿尔托莉雅·卡斯特',
              lv: 90,
              hp: 14500,
              maxHp: 14500,
              np: 5000,
              classId: 5,
              targeted: false,
              isSupport: false,
              skills: [
                { name: '希望的领袖气质', cd: 0, available: true, targetMode: 'none' },
                { name: '湖之加护', cd: 0, available: true, targetMode: 'ally' },
                { name: '选定之杖', cd: 0, available: true, targetMode: 'ally' },
              ],
              npInfo: { name: '围绕我星辰之剑', cardType: 1 },
              buffs: [],
              traits: [],
            },
            {
              instanceId: 'slot-3',
              svtId: 504500,
              name: '助战术呆',
              lv: 90,
              hp: 14500,
              maxHp: 14500,
              np: 0,
              classId: 5,
              targeted: false,
              isSupport: true,
              skills: [
                { name: '希望的领袖气质', cd: 0, available: true, targetMode: 'none' },
                { name: '湖之加护', cd: 0, available: true, targetMode: 'ally' },
                { name: '选定之杖', cd: 0, available: true, targetMode: 'ally' },
              ],
              npInfo: { name: '围绕我星辰之剑', cardType: 1 },
              buffs: [],
              traits: [],
            },
          ],
          backline: [
            {
              instanceId: 'slot-4',
              svtId: 2800100,
              name: '奥伯龙',
              lv: 90,
              hp: 13500,
              maxHp: 13500,
              np: 0,
              classId: 28,
              targeted: false,
              isSupport: false,
              skills: [],
              buffs: [],
              traits: [],
            },
            null,
            null,
          ],
          enemies: [
            {
              slot: 0,
              svtId: 990001,
              name: '敌人 1',
              lv: 80,
              hp: 50000,
              maxHp: 50000,
              charge: 0,
              maxCharge: 3,
              classId: 1,
              hpBars: 1,
              currentBar: 1,
              alive: true,
              targeted: true,
              buffs: [],
              traits: [],
            },
            {
              slot: 1,
              svtId: 990002,
              name: '敌人 2',
              lv: 80,
              hp: 65000,
              maxHp: 65000,
              charge: 1,
              maxCharge: 3,
              classId: 2,
              hpBars: 1,
              currentBar: 1,
              alive: true,
              targeted: false,
              buffs: [],
              traits: [],
            },
          ],
          cards: [
            { actor: 0, cardIndex: 'np', cardType: 2, available: true },
            { actor: 1, cardIndex: 'np', cardType: 1, available: false },
            { actor: 2, cardIndex: 'np', cardType: 1, available: false },
            { actor: 0, cardIndex: 0, cardType: 2, available: true, critRate: 80, expectedDamageRange: [12000, 14500] },
            { actor: 0, cardIndex: 1, cardType: 2, available: true, critRate: 40, expectedDamageRange: [11000, 13000] },
            { actor: 1, cardIndex: 2, cardType: 1, available: true, critRate: 20, expectedDamageRange: [6000, 7200] },
            { actor: 2, cardIndex: 3, cardType: 1, available: true, critRate: 10, expectedDamageRange: [5800, 6900] },
            { actor: 0, cardIndex: 4, cardType: 3, available: true, critRate: 50, expectedDamageRange: [8000, 9600] },
          ],
          mysticCode: {
            id: 2,
            name: '决战用迦勒底制服',
            skills: [
              { name: '整体强化', cd: 0, available: true, targetMode: 'none' },
              { name: '甘德', cd: 0, available: true, targetMode: 'none' },
              { name: '换人', cd: 0, available: true, targetMode: 'none', isOrderChange: true },
            ],
          },
          trace: [],
          logs: [],
        },
      },
    });
    return;
  }
  self.postMessage({ id, ok: true, result: {} });
});
`;

function flattenTranslations(
  value: Record<string, unknown>,
  prefix = '',
  output: Record<string, string> = {},
): Record<string, string> {
  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof item === 'string') {
      output[name] = item;
    } else if (item && typeof item === 'object') {
      flattenTranslations(item as Record<string, unknown>, name, output);
    }
  }
  return output;
}

async function setupRoutes(page: Page, instanceId: string, theme: 'light' | 'dark') {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  const flatZh = flattenTranslations(zh as unknown as Record<string, unknown>);
  let rev = 1;
  let storedConfig: Record<string, unknown> = {
    version: '1.0',
    instances: [{ id: instanceId, name: '配置 1', tasks: [] }],
    settings: { language: 'zh-CN', theme, onboardingCompleted: true },
    lastActiveInstanceId: instanceId,
  };

  await page.route('**/api/interface', (route) =>
    route.fulfill({
      json: {
        interface: pi,
        translations: { zh_cn: flatZh },
        basePath: '',
        dataPath: '/fixture-data',
      },
    }),
  );
  await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
  await page.route('**/i18n/zh-CN.json', (route) => route.fulfill({ json: flatZh }));
  await page.route('**/laplace/laplace-worker.js', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      body: MOCK_LAPLACE_WORKER_JS,
    }),
  );
  await page.route('**/api/config/snapshot', (route) =>
    route.fulfill({ json: { config: storedConfig, revision: String(rev) } }),
  );
  await page.route('**/api/config', (route) => {
    if (route.request().method() === 'PUT') {
      try {
        const body = route.request().postDataJSON() as { config?: Record<string, unknown> } | null;
        if (body?.config) storedConfig = body.config;
      } catch {
        // ignore parse errors
      }
      rev += 1;
      return route.fulfill({ json: { config: storedConfig, revision: String(rev) } });
    }
    return route.fulfill({ json: storedConfig });
  });
  await page.route('**/api/maa/state', (route) =>
    route.fulfill({
      json: {
        instances: {},
        cached_adb_devices: [],
        cached_win32_windows: [],
        cached_wlroots_sockets: [],
        cached_gamescope_instances: [],
      },
    }),
  );
  await page.route('**/api/maa/initialized', (route) =>
    route.fulfill({ json: { initialized: true, version: '5.0.0' } }),
  );
  await page.route('**/api/logs', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/focus/pending', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/local-file**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );
  await page.route('**/api/chaldea/**', (route) => route.fulfill({ json: {} }));
  if (typeof page.routeWebSocket === 'function') {
    await page.routeWebSocket('**/api/ws', () => {});
  }
}

test.use({ actionTimeout: 8000 });

test('Android Landscape (844x390) Battle Editor Secondary Pages Visual & Layout Audit', async ({
  page,
}) => {
  test.setTimeout(45000);
  await page.setViewportSize({ width: 844, height: 390 });
  await setupRoutes(page, 'landscape-audit', 'dark');

  const formation = emptyFormation();
  await page.addInitScript((formationArg) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.removeItem('fgaa.editor-preferences.v1');
    localStorage.setItem(
      'fgaa.battle-library.v1',
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'landscape-audit-cfg',
            data: {
              autoskill_name: '横屏二级页验证',
              autoskill_cmd: '',
              fgaa_chaldea: {
                version: 1,
                region: 'cn',
                quest: { id: 93000001, phase: 1 },
                formation: formationArg,
              },
            },
          },
          {
            id: 'landscape-laplace-cfg',
            data: {
              autoskill_name: '横屏 Laplace 验证',
              autoskill_cmd: '',
              fgaa_chaldea: {
                version: 1,
                region: 'cn',
                quest: { id: 93000001, phase: 1 },
                formation: formationArg,
              },
            },
          },
        ],
      }),
    );
    localStorage.setItem(
      'mxu-config-FGAA',
      JSON.stringify({
        version: '1.0',
        instances: [{ id: 'landscape-audit', name: '配置 1', tasks: [] }],
        settings: { language: 'zh-CN', theme: 'dark', onboardingCompleted: true },
        lastActiveInstanceId: 'landscape-audit',
      }),
    );
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  }, formation);

  await page.goto('/');
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await skipBtn.click();
  }

  await page.getByRole('tab', { name: '战斗', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  const stage = page.locator('.fgo-stage');
  await expect(stage).toBeVisible();

  // 1. BranchRouterModal (full-bleed, single merged header, left/right master-detail split)
  await stage.getByTestId('stage-flow-control-btn').click();
  const routerModal = page.getByTestId('branch-router-modal');
  await expect(routerModal).toBeVisible();
  const routerBox = await routerModal.boundingBox();
  expect(routerBox!.width).toBeGreaterThanOrEqual(840);
  expect(routerBox!.height).toBeGreaterThanOrEqual(386);
  // Right-hand atom inspector should auto-open side-by-side with the formula strip!
  const atomEditor = routerModal.getByTestId('conditional-atom-editor');
  await expect(atomEditor).toBeVisible();
  const atomBox = await atomEditor.boundingBox();
  expect(atomBox!.x).toBeGreaterThan(380); // Positioned in right half!
  await page.screenshot({ path: `${SCREENSHOT_DIR}/01_branch_router_split_844x390.png` });

  // Confirm button in merged top bar should be immediately clickable inside viewport
  const insertBtn = routerModal.getByRole('button', { name: '插入分支到当前位置', exact: true });
  const insertBox = await insertBtn.boundingBox();
  expect(insertBox!.y + insertBox!.height).toBeLessThanOrEqual(52);
  await insertBtn.click();
  await expect(routerModal).toHaveCount(0);

  // 2. BranchConvergeModal (full-bleed, 2-column horizontal layout, zero vertical cramping)
  await stage.getByTestId('stage-converge-btn').click();
  const convergeModal = page.getByTestId('branch-converge-modal');
  await expect(convergeModal).toBeVisible();
  const convergeBox = await convergeModal.boundingBox();
  expect(convergeBox!.width).toBeGreaterThanOrEqual(840);
  expect(convergeBox!.height).toBeGreaterThanOrEqual(386);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/02_branch_converge_wide_844x390.png` });
  await convergeModal.getByRole('button', { name: '取消', exact: true }).click();
  await expect(convergeModal).toHaveCount(0);

  // 3. Master Skills: FGO-faithful horizontal 3-skill floating tray (NOT a vertical list!)
  await stage.getByRole('button', { name: '御主技能', exact: true }).click();
  const masterDialog = stage.getByRole('dialog', { name: '御主技能', exact: true });
  await expect(masterDialog).toBeVisible();
  const masterBox = await masterDialog.boundingBox();
  expect(masterBox!.height).toBeLessThan(220); // Compact horizontal tray, zero wasted void!
  const ms1 = await masterDialog.getByRole('button', { name: '御主技能 1', exact: true }).boundingBox();
  const ms2 = await masterDialog.getByRole('button', { name: '御主技能 2', exact: true }).boundingBox();
  const ms3 = await masterDialog.getByRole('button', { name: '御主技能 3', exact: true }).boundingBox();
  expect(Math.abs(ms1!.y - ms2!.y)).toBeLessThan(4);
  expect(Math.abs(ms2!.y - ms3!.y)).toBeLessThan(4);
  expect(ms2!.x).toBeGreaterThan(ms1!.x + 40);
  expect(ms3!.x).toBeGreaterThan(ms2!.x + 40);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/03_master_right_drawer_844x390.png` });

  // 4. Order Change: FGO-faithful horizontal 6-in-a-row strip ([1][2][3] ⇄ [4][5][6])
  await masterDialog.getByRole('button', { name: '换人', exact: true }).click();
  const swapDialog = stage.getByRole('dialog', { name: '换人', exact: true });
  await expect(swapDialog).toBeVisible();
  const swapCardBoxes = [];
  for (let idx = 1; idx <= 6; idx++) {
    const box = await swapDialog
      .getByRole('button', { name: `从者 ${idx}`, exact: true })
      .boundingBox();
    swapCardBoxes.push(box!);
  }
  for (let idx = 1; idx < 6; idx++) {
    expect(Math.abs(swapCardBoxes[idx].y - swapCardBoxes[0].y)).toBeLessThan(4);
    expect(swapCardBoxes[idx].x).toBeGreaterThan(swapCardBoxes[idx - 1].x + 40);
  }
  await page.screenshot({ path: `${SCREENSHOT_DIR}/04_order_change_side_by_side_844x390.png` });
  await swapDialog.getByRole('button', { name: '取消', exact: true }).click();

  // 5. Skill Target wide overlay (zero multi-row footer wrap)
  await stage.getByRole('button', { name: '从者 1 技能 1', exact: true }).click();
  const targetDialog = stage.getByRole('dialog');
  await expect(targetDialog).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/05_target_overlay_wide_844x390.png` });
  await targetDialog.getByRole('button', { name: '取消', exact: true }).click();

  // 6. Attack + Advanced CardPick (verify crisp <=12px typography + zero offscreen CTA!)
  await stage.getByRole('button', { name: '攻击', exact: true }).click();
  await stage.getByTestId('stage-attack-advanced-toggle').click();
  const presetBtn = stage.getByRole('button', { name: /输出 2 非绿 \+ 宝具/ });
  const presetFontPx = await presetBtn.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(presetFontPx).toBeLessThanOrEqual(12);
  await presetBtn.click();
  await page.waitForTimeout(220);
  const nextWaveBtn = stage.getByRole('button', { name: '出牌 → 下一波次', exact: true });
  const nextWaveBox = await nextWaveBtn.boundingBox();
  expect(nextWaveBox!.y + nextWaveBox!.height).toBeLessThanOrEqual(390);
  await expect(stage.locator('.fgo-chain-slots')).toContainText('红卡/蓝卡');
  // B-P1-5: Verify explicit 3-color chain switcher works in landscape Attack panel
  const colorChainGroup = stage.getByTestId('card-pick-color-chain-group');
  await expect(colorChainGroup).toBeVisible();
  await stage.getByTestId('card-pick-preset-color-arts').click();
  await expect(stage.getByTestId('card-pick-preset-color-arts')).toHaveAttribute('aria-pressed', 'true');
  await expect(stage.locator('.fgo-chain-slots')).toContainText('蓝卡');
  await presetBtn.click();
  await expect(stage.locator('.fgo-chain-slots')).toContainText('红卡/蓝卡');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/06_attack_card_pick_844x390.png` });
  await stage.getByRole('button', { name: '返回', exact: true }).click();

  // 7. Laplace landscape mode + fitted floating utility modals (Env Settings & Upload modal)
  await stage.getByRole('button', { name: '完成编辑', exact: true }).click();
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.getByRole('button', { name: /横屏 Laplace 验证/ }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
  await stage.getByTestId('stage-switch-to-laplace-btn').click();
  const laplace = page.getByTestId('laplace-vertical-editor');
  await expect(laplace).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/07_laplace_shell_844x390.png` });

  // Open Laplace overflow menu -> Environment Settings modal (fitted wide sheet, no empty bottom void)
  await laplace.getByTestId('laplace-overflow-btn').click();
  await laplace.getByRole('menuitem', { name: /环境|参数|设置/ }).click();
  const envDialog = page.getByRole('dialog', { name: /环境|参数|设置/ });
  await expect(envDialog).toBeVisible();
  const envBox = await envDialog.boundingBox();
  expect(envBox!.width).toBeGreaterThanOrEqual(400);
  expect(envBox!.width).toBeLessThanOrEqual(844);
  expect(envBox!.height).toBeLessThan(340);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/08_laplace_env_modal_844x390.png` });
  await page.keyboard.press('Escape');

  // Open Laplace overflow menu -> Upload modal (fitted wide sheet, zero overflow)
  await laplace.getByTestId('laplace-overflow-btn').click();
  await laplace.getByTestId('laplace-upload-menu-item').click();
  const uploadModal = page.getByTestId('laplace-upload-modal');
  await expect(uploadModal).toBeVisible();
  const uploadBox = await uploadModal.boundingBox();
  expect(uploadBox!.width).toBeGreaterThanOrEqual(400);
  expect(uploadBox!.width).toBeLessThanOrEqual(844);
  expect(uploadBox!.height).toBeLessThan(340);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/09_laplace_upload_modal_844x390.png` });
  await page.keyboard.press('Escape');

  // 8. Verify Light Mode at 844x390 on BranchRouterModal & Attack CardPick (zero contrast/overflow bugs)
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await laplace.getByTestId('laplace-view-pill-stage').click();
  await expect(stage).toBeVisible();
  await stage.getByTestId('stage-flow-control-btn').click();
  await expect(routerModal).toBeVisible();
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/10_branch_router_light_844x390.png` });
  await page.keyboard.press('Escape');
});
