import { test, expect, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import { emptyFormation } from '../src/fgaa/formation';
import zh from '../src/i18n/locales/fgaa-zh-CN';

const ARTIFACT_DIR =
  'C:/Users/hepta/.gemini/antigravity/brain/0113d42b-c5d9-412e-8fc6-1928d24a7e1b';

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
        sessionId: 'e2e-laplace-session',
        snapshot: {
          sessionId: 'e2e-laplace-session',
          snapshotId: 'snap-1',
          dataVersion: 1,
          questId: 93000001,
          questName: 'E2E Test Quest',
          phase: 1,
          wave: 1,
          totalWaves: 3,
          turn: 1,
          stars: 10,
          commandSpells: 3,
          enemyRemaining: 3,
          enemyCounts: [3, 3, 3],
          failed: false,
          finished: false,
          won: false,
          fieldTraits: [],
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
              hp: 15000,
              maxHp: 15000,
              np: 10000,
              classId: 1,
              targeted: false,
              isSupport: false,
              skills: [
                { name: 'S1', cd: 0, available: true, targetMode: 'none' },
                { name: 'S2', cd: 0, available: true, targetMode: 'none' },
                { name: 'S3', cd: 0, available: true, targetMode: 'none' },
              ],
              npInfo: { name: '誓约胜利之剑', cardType: 2 },
              buffs: [],
              traits: [],
            },
            null,
            null,
          ],
          backline: [null, null, null],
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
          ],
          cards: [
            { actor: 0, cardIndex: 'np', cardType: 2, available: true },
            { actor: 0, cardIndex: 0, cardType: 2, available: true },
            { actor: 0, cardIndex: 1, cardType: 2, available: true },
            { actor: 0, cardIndex: 2, cardType: 1, available: true },
            { actor: 0, cardIndex: 3, cardType: 3, available: true },
            { actor: 0, cardIndex: 4, cardType: 3, available: true },
          ],
          mysticCode: {
            id: 1,
            name: '极地用迦勒底制服',
            skills: [
              { name: 'M1', cd: 0, available: true, targetMode: 'none' },
              { name: 'M2', cd: 0, available: true, targetMode: 'none' },
              { name: 'M3', cd: 0, available: true, targetMode: 'none' },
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

async function setupFgaaRoutes(
  page: Page,
  opts: { instanceId: string; theme: 'light' | 'dark' },
) {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  const flatZh = flattenTranslations(zh as unknown as Record<string, unknown>);
  let rev = 1;
  let storedConfig: Record<string, unknown> = {
    version: '1.0',
    instances: [{ id: opts.instanceId, name: '配置 1', tasks: [] }],
    settings: { language: 'zh-CN', theme: opts.theme, onboardingCompleted: true },
    lastActiveInstanceId: opts.instanceId,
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
    route.fulfill({
      json: { config: storedConfig, revision: String(rev) },
    }),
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
      return route.fulfill({
        json: { config: storedConfig, revision: String(rev) },
      });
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
    await page.routeWebSocket('**/api/ws', () => {
      // Keep mock WebSocket open silently in static preview mode
    });
  }
}

function attachErrorCollectors(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (text.includes('favicon.ico') || text.includes('/api/ws')) return;
      consoleErrors.push(text);
    }
  });

  return { pageErrors, consoleErrors };
}

async function skipStartupOverlayIfPresent(page: Page) {
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await skipBtn.click();
  }
}

async function assertNoHorizontalOverflow(
  page: Page,
  contextLabel: string,
  modalTestId?: string,
) {
  const result = await page.evaluate((targetTestId) => {
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
    let modalBodyOverflow = 0;
    let modalFound = false;
    if (targetTestId) {
      const modal = document.querySelector(`[data-testid="${targetTestId}"]`);
      if (modal) {
        modalFound = true;
        const bodies = Array.from(modal.querySelectorAll('.overflow-y-auto')) as HTMLElement[];
        for (const body of bodies) {
          modalBodyOverflow = Math.max(modalBodyOverflow, body.scrollWidth - body.clientWidth);
        }
      }
    }
    return {
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      docOverflow,
      modalFound,
      modalBodyOverflow,
    };
  }, modalTestId ?? null);

  expect(
    result.docOverflow,
    `[${contextLabel}] document horizontal overflow (${result.docScrollWidth} > ${result.innerWidth})`,
  ).toBeLessThanOrEqual(1);

  if (modalTestId) {
    expect(result.modalFound, `[${contextLabel}] modal ${modalTestId} should exist`).toBe(true);
    expect(
      result.modalBodyOverflow,
      `[${contextLabel}] modal body horizontal overflow (${result.modalBodyOverflow}px)`,
    ).toBeLessThanOrEqual(1);
  }
}

async function switchDesktopTheme(page: Page, target: 'light' | 'dark') {
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  const appearanceBtn = page.locator('#settings-cat-appearance');
  if (await appearanceBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await appearanceBtn.click();
  } else {
    await page.getByRole('button', { name: /外观/ }).first().click();
  }
  const modeName = target === 'dark' ? /深色/ : /浅色/;
  await page.getByRole('button', { name: modeName }).first().click();
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.classList.contains('dark')),
    )
    .toBe(target === 'dark');
  await page.waitForTimeout(150);
}

async function assertUpgradedCardPickPanelVisible(container: ReturnType<Page['locator']>) {
  await expect(container.getByTestId('card-pick-color-chain-group').first()).toBeVisible();
  for (const label of ['红卡', '蓝卡', '绿卡']) {
    await expect(container.getByRole('button', { name: label, exact: true }).first()).toBeVisible();
  }
  // Zero legacy 7-color buttons ('非红卡' / '非蓝卡' / '非绿卡')
  for (const legacyLabel of ['非红卡', '非蓝卡', '非绿卡']) {
    await expect(container.getByRole('button', { name: legacyLabel, exact: true })).toHaveCount(0);
  }
  // B-P1-5: Advanced card-pick conditions start collapsed by default; expand before verifying controls
  const advToggle = container.getByTestId('card-pick-advanced-toggle').first();
  await expect(advToggle).toBeVisible();
  if ((await advToggle.getAttribute('aria-expanded')) !== 'true') {
    await advToggle.click();
  }
  await expect(advToggle).toHaveAttribute('aria-expanded', 'true');
  // Per-slot minCritRate slider, requireEffective & avoidResist toggles
  const critSlider = container.getByLabel('第 1 张 最低暴击率').first();
  await expect(critSlider).toBeVisible();
  await expect(critSlider).toHaveAttribute('min', '0');
  await expect(critSlider).toHaveAttribute('max', '100');
  await expect(critSlider).toHaveAttribute('step', '10');
  await expect(container.getByRole('button', { name: '仅选克制', exact: true }).first()).toBeVisible();
  await expect(container.getByRole('button', { name: '避开不利', exact: true }).first()).toBeVisible();
  // Selection-level chainGoal select & ranked tie-break preferences
  await expect(container.getByLabel('连携目标').first()).toBeVisible();
  await expect(container.getByRole('button', { name: /暴击优先/ }).first()).toBeVisible();
  await expect(container.getByRole('button', { name: /克制优先/ }).first()).toBeVisible();
  await expect(container.getByRole('button', { name: /从左到右/ }).first()).toBeVisible();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function convergeRowByPath(page: Page, modal: ReturnType<Page['locator']>, pathLabel: string) {
  return modal
    .locator('label[data-testid^="converge-source-"]')
    .filter({
      has: page.locator('span', { hasText: new RegExp(`^${escapeRegExp(pathLabel)}$`) }),
    })
    .first();
}

async function assertSplitPaneSideBySide(
  modal: ReturnType<Page['locator']>,
  contextLabel: string,
) {
  const panes = modal.locator('div.grid > div.overflow-y-auto');
  await expect(panes, `[${contextLabel}] should render 2 side-by-side split panes`).toHaveCount(2);
  const leftBox = await panes.nth(0).boundingBox();
  const rightBox = await panes.nth(1).boundingBox();
  expect(leftBox, `[${contextLabel}] left pane bounding box should exist`).not.toBeNull();
  expect(rightBox, `[${contextLabel}] right pane bounding box should exist`).not.toBeNull();
  expect(
    rightBox!.x,
    `[${contextLabel}] right pane (x=${rightBox!.x}) should be to the right of left pane (end=${leftBox!.x + leftBox!.width})`,
  ).toBeGreaterThanOrEqual(leftBox!.x + leftBox!.width - 2);
  expect(
    Math.abs(rightBox!.y - leftBox!.y),
    `[${contextLabel}] left/right panes should align horizontally`,
  ).toBeLessThanOrEqual(6);
}

async function assertTimelineDockFlushToBottomHud(
  stageDialog: ReturnType<Page['locator']>,
  contextLabel: string,
) {
  const timelineDockBox = await stageDialog.locator('.fgo-timeline-dock').boundingBox();
  const bottomHudBox = await stageDialog.locator('.fgo-bottom-hud').boundingBox();
  expect(timelineDockBox, `[${contextLabel}] .fgo-timeline-dock box should exist`).not.toBeNull();
  expect(bottomHudBox, `[${contextLabel}] .fgo-bottom-hud box should exist`).not.toBeNull();
  const gap = bottomHudBox!.y - (timelineDockBox!.y + timelineDockBox!.height);
  expect(
    gap,
    `[${contextLabel}] gap between .fgo-timeline-dock and .fgo-bottom-hud (${gap}px) must be <= 20px`,
  ).toBeLessThanOrEqual(20);
}

test.describe('Ultra-Compact Inline Chip-Tree, Cross-Fork Converge & Exit-Wave Badges E2E', () => {
  test('Desktop Dark & Light: Separate Add/Converge Buttons, Simultaneous All-At-Once Chip-Tree, Cross-Fork Non-Sibling Converge, Exit-Wave Badges & Classic/Laplace Cleanliness', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 1280, height: 720 });
    await setupFgaaRoutes(page, { instanceId: 'cond-v6-desktop', theme: 'dark' });
    const { pageErrors, consoleErrors } = attachErrorCollectors(page);

    const validFormation = emptyFormation();
    await page.addInitScript((formationArg) => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.removeItem('fgaa.editor-preferences.v1');
      localStorage.setItem(
        'fgaa.battle-library.v1',
        JSON.stringify({
          version: 1,
          entries: [
            {
              id: 'v6-chip-tree-config',
              data: {
                autoskill_name: '超紧凑内联树形分支配置',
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
          instances: [{ id: 'cond-v6-desktop', name: '配置 1', tasks: [] }],
          settings: { language: 'zh-CN', theme: 'dark', onboardingCompleted: true },
          lastActiveInstanceId: 'cond-v6-desktop',
        }),
      );
    }, validFormation);

    await page.goto('/');
    await skipStartupOverlayIfPresent(page);

    // Ensure dark mode is active
    const isDarkInitially = await page.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    );
    if (!isDarkInitially) {
      await switchDesktopTheme(page, 'dark');
    }

    // Open Battle Library & enter unified FgoBattleStageEditor
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    await expect(page.getByTestId('battle-identity-conditional-btn')).toHaveCount(0);
    await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();

    const stageDialog = page.locator('.fgo-stage');
    await expect(stageDialog).toBeVisible();

    // =========================================================================
    // 1. Two Separate Top-Level Toolbar Buttons, Dynamic Total Waves Selector & ZERO 「选牌逻辑」
    // =========================================================================
    const stageAddBranchBtn = stageDialog.getByTestId('stage-flow-control-btn');
    const stageConvergeBtn = stageDialog.getByTestId('stage-converge-btn');
    await expect(stageAddBranchBtn).toBeVisible();
    await expect(stageAddBranchBtn).toContainText('添加分支');
    // B-P1-1: Converge button is hidden until >= 2 branches exist in the active turn
    await expect(stageConvergeBtn).toHaveCount(0);
    await expect(stageDialog.getByTestId('stage-card-selection-btn')).toHaveCount(0);

    // Change stage-total-waves-select from default 3 -> 5 (dynamically drives maxWaves!)
    const totalWavesSelect = stageDialog.getByTestId('stage-total-waves-select');
    await expect(totalWavesSelect).toBeVisible();
    await expect(totalWavesSelect).toHaveValue('3');
    await totalWavesSelect.selectOption('5');
    await expect(totalWavesSelect).toHaveValue('5');

    // =========================================================================
    // 2. BranchRouterModal (3 Branches, Many-to-One Routes, Default -> 分支 3)
    // =========================================================================
    await stageAddBranchBtn.click();
    const routerModal = page.getByTestId('branch-router-modal');
    await expect(routerModal).toBeVisible();

    await routerModal.getByRole('button', { name: '添加分支', exact: true }).click();
    await expect(routerModal.getByLabel('输入分支名称')).toHaveCount(3);

    const addRouteBtn = routerModal.getByRole('button', { name: '添加条件规则', exact: true });
    await addRouteBtn.click();
    await addRouteBtn.click();
    const routeTargetSelects = routerModal.getByLabel('进入分支');
    await expect(routeTargetSelects).toHaveCount(3);

    const branch1Val = await routeTargetSelects.nth(0).locator('option').nth(0).getAttribute('value');
    const branch2Val = await routeTargetSelects.nth(0).locator('option').nth(1).getAttribute('value');
    const branch3Val = await routeTargetSelects.nth(0).locator('option').nth(2).getAttribute('value');
    expect(branch1Val).toBeTruthy();
    expect(branch2Val).toBeTruthy();
    expect(branch3Val).toBeTruthy();

    await routeTargetSelects.nth(0).selectOption(branch1Val!);
    await routeTargetSelects.nth(1).selectOption(branch2Val!);
    await routeTargetSelects.nth(2).selectOption(branch1Val!);
    await routerModal.getByLabel('全都不满足时默认进入').selectOption(branch3Val!);

    // Verify LogicExprEditor + AtomicSentenceEditor:
    // (a) 战斗进度 -> 当前战斗面 (dynamic max=5 from stage-total-waves-select!) & 战斗总面数
    // (b) 敌方阵容 -> 剩余敌人数 (0..12 slider) & 场上敌人数
    // (c) 当前手牌 -> 0..5 slider with ZERO redundant numeric quick buttons
    const rule1Formula = routerModal.getByRole('group', { name: '条件逻辑表达式' }).first();
    const atomEditor = routerModal.getByTestId('conditional-atom-editor');
    // B-P1-5: Desktop split BranchRouterModal auto-expands the first rule's atom editor by default
    if (!(await atomEditor.isVisible())) {
      await rule1Formula.getByRole('button', { name: /前排 #1/ }).first().click();
    }
    await expect(atomEditor).toBeVisible();

    // Check 战斗进度 (当前战斗面 slider max === 5, 战斗总面数 visible)
    await atomEditor.getByRole('button', { name: '战斗进度', exact: true }).click();
    await expect(atomEditor.getByRole('button', { name: '当前战斗面', exact: true })).toBeVisible();
    await expect(atomEditor.getByRole('button', { name: '战斗总面数', exact: true })).toBeVisible();
    const waveSlider = atomEditor.locator('input[type="range"]');
    await expect(waveSlider).toHaveAttribute('min', '1');
    await expect(waveSlider).toHaveAttribute('max', '5');
    for (const num of ['1', '2', '3', '4', '5']) {
      await expect(atomEditor.getByRole('button', { name: num, exact: true })).toHaveCount(0);
    }

    // Check 敌方阵容 (剩余敌人数 / 在场敌人数 / 未登场敌人数 options & 0..12 slider, zero duplicate number buttons)
    await atomEditor.getByRole('button', { name: '敌方阵容', exact: true }).click();
    const enemyAttrSelect = atomEditor.locator('select').first();
    await expect(enemyAttrSelect.locator('option[value="remainingCount"]')).toHaveText('剩余敌人数');
    await expect(enemyAttrSelect.locator('option[value="visibleCount"]')).toHaveText('在场敌人数');
    await expect(enemyAttrSelect.locator('option[value="unspawnedCount"]')).toHaveText('未登场敌人数');
    await enemyAttrSelect.selectOption('unspawnedCount');
    const enemySlider = atomEditor.locator('input[type="range"]');
    await expect(enemySlider).toHaveAttribute('min', '0');
    await expect(enemySlider).toHaveAttribute('max', '12');
    for (const num of ['0', '1', '2', '3', '4', '5']) {
      await expect(atomEditor.getByRole('button', { name: num, exact: true })).toHaveCount(0);
    }

    // Switch back to 当前手牌 -> drive range slider to 3 & verify ZERO duplicate number buttons
    await atomEditor.getByRole('button', { name: '当前手牌', exact: true }).click();
    const slider = atomEditor.locator('input[type="range"]');
    await expect(slider).toBeVisible();
    for (const num of ['0', '1', '2', '3', '4', '5']) {
      await expect(atomEditor.getByRole('button', { name: num, exact: true })).toHaveCount(0);
    }
    await slider.fill('3');
    await expect(slider).toHaveValue('3');
    await expect(rule1Formula).toContainText('3');

    await assertSplitPaneSideBySide(routerModal, 'Desktop Dark BranchRouterModal');
    await assertNoHorizontalOverflow(page, 'Desktop Dark BranchRouterModal', 'branch-router-modal');
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${ARTIFACT_DIR}/v8-03-branch-router-split-dark.png` });
    await routerModal.getByRole('button', { name: '插入分支到当前位置', exact: true }).click();
    await expect(routerModal).toHaveCount(0);
    await expect(stageDialog).toBeVisible();

    // =========================================================================
    // 3. Ultra-Compact Inline Chip-Tree (ZERO drill-down hiding!)
    // =========================================================================
    const treeTimeline = stageDialog.getByTestId('stage-tree-timeline');
    await expect(treeTimeline).toBeVisible();
    await expect(stageDialog.getByTestId('stage-fork-bar')).toHaveCount(0);
    await expect(stageDialog.getByTestId('tree-drill-up-btn')).toHaveCount(0);
    await expect(stageDialog.getByTestId('tree-converge-btn')).toHaveCount(0);
    await expect(stageConvergeBtn).toBeVisible();
    await expect(stageConvergeBtn).toContainText('收束分支');
    await expect(stageConvergeBtn).toBeEnabled();

    const outerForkChip = treeTimeline.getByTestId('tree-fork-chip').first();
    await expect(outerForkChip).toBeVisible();
    await expect(outerForkChip).toContainText('3');
    const outerForkSummary = treeTimeline.getByTestId('tree-fork-summary').first();
    await expect(outerForkSummary).toBeVisible();
    await expect(outerForkSummary).toContainText('→ 分支 1');
    await expect(outerForkSummary).toContainText('否则 → 分支 3');

    const allBranchRows = treeTimeline.locator('[data-testid^="tree-branch-row-"]');
    await expect(allBranchRows).toHaveCount(3);
    await expect(allBranchRows.nth(0)).toContainText('分支 1');
    await expect(allBranchRows.nth(1)).toContainText('分支 2');
    await expect(allBranchRows.nth(2)).toContainText('分支 3');
    await expect(allBranchRows.nth(2)).not.toContainText('默认');

    const noTargetBtn = stageDialog.getByRole('button', { name: '无目标', exact: true });

    // In 分支 1 (active by default): add skill a + Attack (高级选项 · 选牌逻辑 + 下一波 -> 出 W2!)
    await stageDialog.getByRole('button', { name: '从者 1 技能 1', exact: true }).click();
    if (await noTargetBtn.isVisible({ timeout: 500 }).catch(() => false)) {
      await noTargetBtn.click();
    }
    await expect(allBranchRows.nth(0).locator('.fgo-action-chip', { hasText: /^a/ })).toBeVisible();

    await stageDialog.getByRole('button', { name: '攻击', exact: true }).click();
    const stageAttackAdvToggle = stageDialog.getByTestId('stage-attack-advanced-toggle');
    await expect(stageAttackAdvToggle).toBeVisible();
    await stageAttackAdvToggle.click();
    await expect(stageAttackAdvToggle).toHaveAttribute('aria-expanded', 'true');
    const presetNonQuickNp = stageDialog.getByRole('button', { name: /输出 2 非绿 \+ 宝具/ });
    await expect(presetNonQuickNp).toBeVisible();
    await presetNonQuickNp.click();
    await assertUpgradedCardPickPanelVisible(stageDialog);
    await expect(stageDialog).toContainText('非绿（红/蓝）');

    // Configure per-slot minCritRate, avoidResist & chainGoal on inline CardPickEditorPanel
    const slot1CritSlider = stageDialog.getByLabel('第 1 张 最低暴击率').first();
    await slot1CritSlider.fill('80');
    await expect(slot1CritSlider).toHaveValue('80');
    await stageDialog.getByRole('button', { name: '避开不利', exact: true }).first().click();
    await stageDialog.getByLabel('连携目标').first().selectOption('brave_chain');
    await expect(stageDialog.getByTestId('stage-card-pick-program-btn')).toBeVisible();

    await assertNoHorizontalOverflow(page, 'Desktop Dark Upgraded Attack Panel');
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${ARTIFACT_DIR}/v7-03-attack-panel-dark.png` });

    // Open CardPickProgramModal -> add conditional rule -> test critCards, canBraveChain, canColorChain!
    await stageDialog.getByTestId('stage-card-pick-program-btn').click();
    const cardPickModal = page.getByTestId('card-pick-program-modal');
    await expect(cardPickModal).toBeVisible();
    await assertNoHorizontalOverflow(
      page,
      'Desktop Dark CardPickProgramModal (Empty)',
      'card-pick-program-modal',
    );

    await cardPickModal.getByTestId('card-pick-add-rule-btn').click();
    const pickRuleFormula = cardPickModal.getByRole('group', { name: '条件逻辑表达式' }).first();
    await expect(pickRuleFormula).toBeVisible();
    await pickRuleFormula.getByRole('button', { name: /前排 #1/ }).first().click();

    const pickAtomEditor = cardPickModal.getByTestId('conditional-atom-editor');
    await expect(pickAtomEditor).toBeVisible();
    const pickAttrSelect = pickAtomEditor.getByLabel('属性');

    // 1) critCards (minCritRate slider 0..100 step 10 + count slider 0..5, 0 duplicate number buttons)
    await pickAttrSelect.selectOption('critCards');
    const condCritSlider = pickAtomEditor.getByLabel('最低暴击率');
    await expect(condCritSlider).toBeVisible();
    await expect(condCritSlider).toHaveAttribute('min', '0');
    await expect(condCritSlider).toHaveAttribute('max', '100');
    await expect(condCritSlider).toHaveAttribute('step', '10');
    await condCritSlider.fill('80');
    await expect(condCritSlider).toHaveValue('80');
    for (const num of ['0', '1', '2', '3', '4', '5']) {
      await expect(pickAtomEditor.getByRole('button', { name: num, exact: true })).toHaveCount(0);
    }

    // 2) canBraveChain (includeNp checkbox + Yes/No pills)
    await pickAttrSelect.selectOption('canBraveChain');
    await expect(pickAtomEditor.getByText('含宝具', { exact: true })).toBeVisible();
    await expect(pickAtomEditor.getByRole('button', { name: '是', exact: true })).toBeVisible();
    await expect(pickAtomEditor.getByRole('button', { name: '否', exact: true })).toBeVisible();

    // 3) canColorChain (any/buster/arts/quick color select + Yes/No pills)
    await pickAttrSelect.selectOption('canColorChain');
    const colorChainSelect = pickAtomEditor.locator('select').last();
    await expect(colorChainSelect.locator('option[value=""]')).toHaveText('任意颜色');
    await expect(colorChainSelect.locator('option[value="buster"]')).toHaveText('红卡');
    await expect(colorChainSelect.locator('option[value="arts"]')).toHaveText('蓝卡');
    await expect(colorChainSelect.locator('option[value="quick"]')).toHaveText('绿卡');
    await expect(pickAtomEditor.getByRole('button', { name: '是', exact: true })).toBeVisible();

    // Switch back to critCards (80% minCritRate) & expand rule advanced conditions to set chainGoal = brave_chain
    await pickAttrSelect.selectOption('critCards');
    await pickAtomEditor.getByLabel('最低暴击率').fill('80');
    const modalAdvToggle = cardPickModal.getByTestId('card-pick-advanced-toggle').first();
    if ((await modalAdvToggle.getAttribute('aria-expanded')) !== 'true') {
      await modalAdvToggle.click();
    }
    await cardPickModal.getByLabel('连携目标').first().selectOption('brave_chain');

    await assertSplitPaneSideBySide(cardPickModal, 'Desktop Dark CardPickProgramModal');
    await assertNoHorizontalOverflow(
      page,
      'Desktop Dark CardPickProgramModal (With Rule)',
      'card-pick-program-modal',
    );
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${ARTIFACT_DIR}/v8-01-card-pick-split-dark.png` });

    // Confirm CardPickProgramModal -> verify compact rule summary appears on Attack screen!
    await cardPickModal.getByTestId('card-pick-program-confirm-btn').click();
    await expect(cardPickModal).toHaveCount(0);
    await expect(stageDialog).toContainText('1 条规则');

    await stageDialog.getByRole('button', { name: '出牌 → 下一波次', exact: true }).click();

    const pickCardsChip = allBranchRows
      .nth(0)
      .locator('[data-testid^="tree-pickcards-chip-"]')
      .first();
    await expect(pickCardsChip).toBeVisible();
    await expect(pickCardsChip).toContainText('1');
    await expect(allBranchRows.nth(0)).toContainText('出 W2');

    // Click 分支 2 row directly -> add skill d
    await allBranchRows.nth(1).click();
    await stageDialog.getByRole('button', { name: '从者 2 技能 1', exact: true }).click();
    if (await noTargetBtn.isVisible({ timeout: 500 }).catch(() => false)) {
      await noTargetBtn.click();
    }
    await expect(allBranchRows.nth(1).locator('.fgo-action-chip', { hasText: /^d/ })).toBeVisible();

    // Click 分支 3 row directly -> click top-level 「添加分支」 -> insert nested 2-branch fork (分支套分支)!
    await allBranchRows.nth(2).click();
    await stageAddBranchBtn.click();
    await expect(routerModal).toBeVisible();
    await routerModal.getByRole('button', { name: '插入分支到当前位置', exact: true }).click();
    await expect(routerModal).toHaveCount(0);

    // ALL 5 branch rows (3 outer + 2 nested) & BOTH fork chips are visible AT ONCE!
    await expect(treeTimeline.getByTestId('tree-fork-chip')).toHaveCount(2);
    await expect(allBranchRows).toHaveCount(5);

    // =========================================================================
    // 4. Cross-Fork Non-Sibling 「收束分支」 + Exit-Wave Badges & Mismatch Warning
    // =========================================================================
    await stageConvergeBtn.click();
    const convergeModal = page.getByTestId('branch-converge-modal');
    await expect(convergeModal).toBeVisible();

    const rowB1 = convergeRowByPath(page, convergeModal, '分支 1');
    const rowB2 = convergeRowByPath(page, convergeModal, '分支 2');
    const rowB3Inner1 = convergeRowByPath(page, convergeModal, '分支 3 › 分支 1');
    const rowB3Inner2 = convergeRowByPath(page, convergeModal, '分支 3 › 分支 2');

    await expect(rowB1).toBeVisible();
    await expect(rowB1).toContainText('W2');
    await expect(rowB2).toBeVisible();
    await expect(rowB2).toContainText('W1');
    await expect(rowB3Inner1).toBeVisible();
    await expect(rowB3Inner1).toContainText('W1');
    await expect(rowB3Inner2).toBeVisible();
    await expect(rowB3Inner2).toContainText('W1');

    const cbB1 = rowB1.locator('input[type="checkbox"]');
    const cbB2 = rowB2.locator('input[type="checkbox"]');
    const cbB3Inner1 = rowB3Inner1.locator('input[type="checkbox"]');

    // Verify mismatch warning when 分支 1 (W2) + 分支 2 (W1) are checked
    if (!(await cbB1.isChecked())) await cbB1.check();
    if (!(await cbB2.isChecked())) await cbB2.check();
    const mismatchWarn = convergeModal.getByTestId('converge-wave-mismatch-warn');
    await expect(mismatchWarn).toBeVisible();
    await expect(mismatchWarn).toContainText('W1/W2');

    // Untick 分支 1 and tick non-sibling 分支 3 › 分支 1 (both W1 -> warning clears!)
    await cbB1.uncheck();
    if (!(await cbB3Inner1.isChecked())) await cbB3Inner1.check();
    await expect(mismatchWarn).toHaveCount(0);
    await assertNoHorizontalOverflow(page, 'Desktop Dark Cross-Fork BranchConvergeModal', 'branch-converge-modal');

    await convergeModal.getByRole('button', { name: '完成', exact: true }).click();
    await expect(convergeModal).toHaveCount(0);

    // Add skill g into turn-level 「收束 1」 row (already active after confirm)
    const mergeRow = treeTimeline.locator('[data-testid^="tree-merge-row-"]').first();
    await expect(mergeRow).toBeVisible();
    await expect(mergeRow).toContainText('收束 1');
    await stageDialog.getByRole('button', { name: '从者 3 技能 1', exact: true }).click();
    if (await noTargetBtn.isVisible({ timeout: 500 }).catch(() => false)) {
      await noTargetBtn.click();
    }

    // =========================================================================
    // 5. Simultaneous All-At-Once Assertions & Compact Height Check (<= 280px)
    // =========================================================================
    const b1Row = allBranchRows.nth(0);
    const b2Row = allBranchRows.nth(1);
    const b3Row = allBranchRows.nth(2);
    const b3Nested1Row = allBranchRows.nth(3);
    const b3Nested2Row = allBranchRows.nth(4);

    await expect(b1Row).toBeVisible();
    await expect(b1Row.locator('.fgo-action-chip', { hasText: /^a/ })).toBeVisible();
    await expect(b1Row.locator('[data-testid^="tree-pickcards-chip-"]').first()).toBeVisible();
    await expect(b1Row).toContainText('出 W2');

    await expect(b2Row).toBeVisible();
    await expect(b2Row.locator('.fgo-action-chip', { hasText: /^d/ })).toBeVisible();
    await expect(b2Row.locator('[data-testid^="tree-branch-converge-jump-"]')).toContainText('→ 收束 1');

    await expect(b3Row).toBeVisible();
    await expect(b3Row).not.toContainText('默认');
    await expect(b3Row.getByTestId('tree-fork-chip')).toContainText('2');
    await expect(b3Row.getByTestId('tree-fork-summary')).toBeVisible();

    await expect(b3Nested1Row).toBeVisible();
    await expect(b3Nested1Row.locator('[data-testid^="tree-branch-converge-jump-"]')).toContainText('→ 收束 1');
    await expect(b3Nested2Row).toBeVisible();
    await expect(b3Nested2Row).not.toContainText('默认');

    await expect(mergeRow).toBeVisible();
    await expect(mergeRow.locator('.fgo-action-chip', { hasText: /^g/ })).toBeVisible();

    // Assert .fgo-timeline-dock fills vertical space flush down to .fgo-bottom-hud (gap <= 20px)
    await assertTimelineDockFlushToBottomHud(stageDialog, 'Desktop Dark Stage');

    await assertNoHorizontalOverflow(page, 'Desktop Dark Ultra-Compact Inline Chip-Tree');
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${ARTIFACT_DIR}/v8-05-stage-filled-desktop-dark.png` });

    // Assert clicking tiny [data-testid="tree-fork-chip"] OR [data-testid="tree-fork-summary"] opens BranchRouterModal directly!
    await treeTimeline.getByTestId('tree-fork-chip').first().click();
    await expect(routerModal).toBeVisible();
    await expect(routerModal.getByLabel('输入分支名称')).toHaveCount(3);
    await page.keyboard.press('Escape');
    await expect(routerModal).toHaveCount(0);
    await expect(stageDialog).toBeVisible();

    await treeTimeline.getByTestId('tree-fork-summary').first().click();
    await expect(routerModal).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(routerModal).toHaveCount(0);
    await expect(stageDialog).toBeVisible();

    // Assert clicking [data-testid="tree-edit-merge-btn"] opens BranchConvergeModal directly!
    await mergeRow.getByTestId('tree-edit-merge-btn').click();
    await expect(convergeModal).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(convergeModal).toHaveCount(0);
    await expect(stageDialog).toBeVisible();

    // =========================================================================
    // 6. FGAA -> Chaldea Conversion Blocker (when using extended logic)
    // =========================================================================
    // This config has BOTH extended flow control (branches + merge) and extended card-pick logic,
    // so clicking switch-to-Chaldea MUST immediately block with an explicit explanation modal!
    await stageDialog.getByTestId('stage-switch-to-laplace-btn').click();
    const blockedModal = page.getByTestId('fgaa-to-chaldea-blocked-modal');
    await expect(blockedModal).toBeVisible();
    await expect(blockedModal.getByTestId('fgaa-to-chaldea-blocked-reasons')).toContainText(
      '拓展流程控制',
    );
    await expect(blockedModal.getByTestId('fgaa-to-chaldea-blocked-reasons')).toContainText(
      '拓展选卡逻辑',
    );
    await expect(page.getByTestId('laplace-vertical-editor')).toHaveCount(0);
    await blockedModal.getByTestId('fgaa-to-chaldea-blocked-ok').click();
    await expect(blockedModal).toHaveCount(0);
    await expect(stageDialog).toBeVisible();
    await stageDialog.getByRole('button', { name: '完成编辑', exact: true }).click();
    await expect(stageDialog).toHaveCount(0);

    // =========================================================================
    // 7. Switch to Light Mode -> Verify Library Badges & Light Chip-Tree (v6-02)
    // =========================================================================
    await switchDesktopTheme(page, 'light');
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    const identityStatus = page.getByTestId('battle-identity-conditional-status');
    await expect(identityStatus).toBeVisible();
    await expect(identityStatus).toContainText('W1T1');
    await expect(identityStatus).toContainText(/流程 \d+/);
    await expect(identityStatus).toContainText(/选牌 \d+/);
    await assertNoHorizontalOverflow(page, 'Desktop Light Unified Battle Library');

    await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
    await expect(stageDialog).toBeVisible();
    await expect(treeTimeline).toBeVisible();
    await expect(treeTimeline.locator('[data-testid^="tree-branch-row-"]')).toHaveCount(5);
    await expect(treeTimeline.locator('[data-testid^="tree-merge-row-"]').first()).toContainText('收束 1');

    await assertTimelineDockFlushToBottomHud(stageDialog, 'Desktop Light Stage');

    await assertNoHorizontalOverflow(page, 'Desktop Light Ultra-Compact Inline Chip-Tree');
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${ARTIFACT_DIR}/v6-02-chip-tree-light.png` });

    // Open saved pickCards chip in Light mode -> open CardPickProgramModal -> capture v8-02 Light!
    await treeTimeline.locator('[data-testid^="tree-pickcards-chip-"]').first().click();
    await expect(stageDialog.getByTestId('stage-card-pick-program-btn')).toBeVisible();
    await stageDialog.getByTestId('stage-card-pick-program-btn').click();
    const lightCardPickModal = page.getByTestId('card-pick-program-modal');
    await expect(lightCardPickModal).toBeVisible();
    await assertSplitPaneSideBySide(lightCardPickModal, 'Desktop Light CardPickProgramModal');
    await assertNoHorizontalOverflow(
      page,
      'Desktop Light CardPickProgramModal',
      'card-pick-program-modal',
    );
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${ARTIFACT_DIR}/v8-02-card-pick-split-light.png` });
    await page.keyboard.press('Escape');
    await expect(lightCardPickModal).toHaveCount(0);
    await stageDialog.getByRole('button', { name: '返回', exact: true }).click();

    await stageDialog.getByRole('button', { name: '完成编辑', exact: true }).click();
    await expect(stageDialog).toHaveCount(0);

    // =========================================================================
    // 8. Pure Linear FGAA <-> Chaldea Switch & Classic FGA Stage Color Theme
    // =========================================================================
    // Verify a pure linear battle (no FGAA extended logic) CAN switch cleanly to Chaldea vertical mode,
    // and Chaldea vertical mode has ZERO legacy classic pill or FGAA flow-control/card-pick UI!
    await page.getByRole('button', { name: '新建配置', exact: true }).click();
    await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
    await expect(stageDialog).toBeVisible();
    await stageDialog.getByTestId('stage-switch-to-laplace-btn').click();
    const laplaceEditor = page.getByTestId('laplace-vertical-editor');
    await expect(laplaceEditor).toBeVisible();
    await expect(laplaceEditor.getByTestId('laplace-view-pill-stage')).toBeVisible();
    await expect(laplaceEditor.getByTestId('laplace-view-pill-classic')).toHaveCount(0);
    await expect(laplaceEditor.getByTestId('laplace-flow-control-btn')).toHaveCount(0);
    await expect(laplaceEditor.getByTestId('laplace-card-selection-btn')).toHaveCount(0);
    await expect(laplaceEditor.getByTestId('laplace-writeback-btn')).toHaveCount(0);

    await laplaceEditor.getByTestId('laplace-view-pill-stage').click();
    await expect(stageDialog).toBeVisible();
    await stageDialog.getByRole('button', { name: '完成编辑', exact: true }).click();
    await expect(stageDialog).toHaveCount(0);

    // Verify Classic FGA color palette is now a Stage Theme setting (not a separate editor mode)
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    await page.getByRole('button', { name: 'FGA', exact: true }).click();
    const stageThemeSelect = page.getByTestId('stage-theme-select');
    await expect(stageThemeSelect).toBeVisible();
    await stageThemeSelect.selectOption('classic');
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
    await expect(stageDialog).toBeVisible();
    await expect(stageDialog).toHaveAttribute('data-stage-theme', 'classic');
    await expect(stageDialog.getByRole('button', { name: '从者 1 技能 1', exact: true })).toHaveCSS(
      'background-color',
      'rgb(198, 40, 40)',
    );
    await stageDialog.getByRole('button', { name: '完成编辑', exact: true }).click();
    await expect(stageDialog).toHaveCount(0);

    expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join('; ')}`).toEqual([]);
    expect(consoleErrors, `Unexpected console.errors: ${consoleErrors.join('; ')}`).toEqual([]);
  });

  test('Android Mobile Landscape (844x390) & Portrait (390x844) Dark Audit: Inline Chip-Tree, Separate Buttons & Laplace', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await setupFgaaRoutes(page, { instanceId: 'cond-v6-mobile', theme: 'dark' });
    const { pageErrors, consoleErrors } = attachErrorCollectors(page);

    await page.addInitScript(() => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.removeItem('fgaa.editor-preferences.v1');
      localStorage.removeItem('fgaa.battle-library.v1');
      localStorage.setItem(
        'mxu-config-FGAA',
        JSON.stringify({
          version: '1.0',
          instances: [{ id: 'cond-v6-mobile', name: '配置 1', tasks: [] }],
          settings: { language: 'zh-CN', theme: 'dark', onboardingCompleted: true },
          lastActiveInstanceId: 'cond-v6-mobile',
        }),
      );
      Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
    });

    // Android Mobile Landscape (844x390)
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/');
    await skipStartupOverlayIfPresent(page);

    const isDarkInitially = await page.evaluate(() =>
      document.documentElement.classList.contains('dark'),
    );
    if (!isDarkInitially) {
      await page.locator('#fgaa-mobile-menu-button').click();
      await page.locator('#fgaa-drawer-section-settings').click();
      await page.locator('#fgaa-drawer-settings').click();
      await page.locator('#settings-cat-appearance').click();
      await page.getByRole('button', { name: /深色/ }).first().click();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
        .toBe(true);
    }

    await page.getByRole('tab', { name: '战斗', exact: true }).click();
    const newBtnInMain = page.getByRole('button', { name: '新建配置', exact: true });
    if (await newBtnInMain.isVisible({ timeout: 1000 }).catch(() => false)) {
      await newBtnInMain.click();
    } else {
      await page.locator('#fgaa-mobile-menu-button').click();
      await page.getByRole('button', { name: '新建配置', exact: true }).click();
    }

    await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();
    const stageDialog = page.locator('.fgo-stage');
    await expect(stageDialog).toBeVisible();
    await expect(stageDialog.getByTestId('stage-card-selection-btn')).toHaveCount(0);
    await expect(stageDialog.getByTestId('stage-flow-control-btn')).toBeVisible();
    // B-P1-1: Converge button is hidden until >= 2 branches exist
    await expect(stageDialog.getByTestId('stage-converge-btn')).toHaveCount(0);

    // Insert 2-branch fork -> add skill a & Attack (nextWave -> 出 W2) in 分支 1 -> skill d in 分支 2 -> converge
    await stageDialog.getByTestId('stage-flow-control-btn').click();
    const routerModal = page.getByTestId('branch-router-modal');
    await expect(routerModal).toBeVisible();
    await assertSplitPaneSideBySide(routerModal, 'Android Landscape BranchRouterModal');
    await assertNoHorizontalOverflow(page, 'Android Landscape BranchRouterModal', 'branch-router-modal');
    await routerModal.getByRole('button', { name: '插入分支到当前位置', exact: true }).click();
    await expect(routerModal).toHaveCount(0);
    await expect(stageDialog.getByTestId('stage-converge-btn')).toBeVisible();

    const treeTimeline = stageDialog.getByTestId('stage-tree-timeline');
    await expect(treeTimeline).toBeVisible();
    await expect(stageDialog.getByTestId('stage-fork-bar')).toHaveCount(0);
    const mobileBranchRows = treeTimeline.locator('[data-testid^="tree-branch-row-"]');
    await expect(mobileBranchRows).toHaveCount(2);

    await stageDialog.getByRole('button', { name: '从者 1 技能 1', exact: true }).click();
    const noTargetBtn = stageDialog.getByRole('button', { name: '无目标', exact: true });
    if (await noTargetBtn.isVisible({ timeout: 500 }).catch(() => false)) {
      await noTargetBtn.click();
    }

    await stageDialog.getByRole('button', { name: '攻击', exact: true }).click();
    const mobileAttackAdvToggle = stageDialog.getByTestId('stage-attack-advanced-toggle');
    await expect(mobileAttackAdvToggle).toBeVisible();
    await mobileAttackAdvToggle.click();
    await stageDialog.getByTestId('stage-card-pick-program-btn').click();
    const mobileCardPickModal = page.getByTestId('card-pick-program-modal');
    await expect(mobileCardPickModal).toBeVisible();
    await assertSplitPaneSideBySide(mobileCardPickModal, 'Android Landscape CardPickProgramModal');
    await assertNoHorizontalOverflow(
      page,
      'Android Landscape CardPickProgramModal',
      'card-pick-program-modal',
    );
    // Also verify CardPickProgramModal on Android Portrait (390x844) stacks cleanly with 0 horizontal overflow!
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(100);
    await expect(mobileCardPickModal.locator('div.grid > div.overflow-y-auto')).toHaveCount(0);
    await assertNoHorizontalOverflow(
      page,
      'Android Portrait CardPickProgramModal',
      'card-pick-program-modal',
    );
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(100);
    await page.keyboard.press('Escape');
    await expect(mobileCardPickModal).toHaveCount(0);
    await stageDialog.getByRole('button', { name: '出牌 → 下一波次', exact: true }).click();
    await expect(mobileBranchRows.nth(0)).toContainText('出 W2');

    await mobileBranchRows.nth(1).click();
    await stageDialog.getByRole('button', { name: '从者 2 技能 1', exact: true }).click();
    if (await noTargetBtn.isVisible({ timeout: 500 }).catch(() => false)) {
      await noTargetBtn.click();
    }

    await stageDialog.getByTestId('stage-converge-btn').click();
    const convergeModal = page.getByTestId('branch-converge-modal');
    await expect(convergeModal).toBeVisible();
    await expect(convergeModal.getByTestId('converge-wave-mismatch-warn')).toBeVisible();
    await convergeModal.getByRole('button', { name: '完成', exact: true }).click();
    await expect(convergeModal).toHaveCount(0);

    const mobileMergeRow = treeTimeline.locator('[data-testid^="tree-merge-row-"]').first();
    await expect(mobileMergeRow).toBeVisible();
    await stageDialog.getByRole('button', { name: '从者 3 技能 1', exact: true }).click();
    if (await noTargetBtn.isVisible({ timeout: 500 }).catch(() => false)) {
      await noTargetBtn.click();
    }
    await expect(mobileMergeRow.locator('.fgo-action-chip', { hasText: /^g/ })).toBeVisible();

    await assertTimelineDockFlushToBottomHud(stageDialog, 'Android Landscape Stage');
    await assertNoHorizontalOverflow(page, 'Android Landscape Ultra-Compact Inline Chip-Tree');
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${ARTIFACT_DIR}/v8-04-stage-filled-mobile-landscape-dark.png` });

    // Verify clicking switch-to-Chaldea on a branched battle shows the blocker dialog cleanly on mobile!
    await stageDialog.getByTestId('stage-switch-to-laplace-btn').click();
    const mobileBlockedModal = page.getByTestId('fgaa-to-chaldea-blocked-modal');
    await expect(mobileBlockedModal).toBeVisible();
    await assertNoHorizontalOverflow(page, 'Android Landscape FGAA->Chaldea Blocker Modal');
    await mobileBlockedModal.getByTestId('fgaa-to-chaldea-blocked-ok').click();
    await expect(mobileBlockedModal).toHaveCount(0);
    await expect(page.getByTestId('laplace-vertical-editor')).toHaveCount(0);

    expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join('; ')}`).toEqual([]);
    expect(consoleErrors, `Unexpected console.errors: ${consoleErrors.join('; ')}`).toEqual([]);
  });
});
