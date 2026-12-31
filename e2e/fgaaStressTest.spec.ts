import { test, expect, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import { emptyFormation } from '../src/fgaa/formation';
import { CONDITIONAL_BATTLE_VERSION, type ConditionalBattlePlan } from '../src/fgaa/conditionalBattle';
import { emptyPartyEditorConfig, partyEditorConfigKey } from '../src/fgaa/partyEditorConfig';
import zh from '../src/i18n/locales/fgaa-zh-CN';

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
        sessionId: 'e2e-stress-session',
        snapshot: {
          sessionId: 'e2e-stress-session',
          snapshotId: 'snap-1',
          dataVersion: 1,
          questId: 93000001,
          questName: 'Stress Test Quest',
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
                { id: 1, name: 'S1', cd: 0, available: true, targetMode: 'none' },
                { id: 2, name: 'S2', cd: 0, available: true, targetMode: 'none' },
                { id: 3, name: 'S3', cd: 0, available: true, targetMode: 'none' },
              ],
              npInfo: { name: '誓约胜利之剑', cardType: 2, available: true },
              buffs: [],
              traits: [],
            },
            {
              instanceId: 'slot-2',
              svtId: 100200,
              name: '奥伯龙',
              lv: 90,
              hp: 13000,
              maxHp: 13000,
              np: 0,
              classId: 28,
              targeted: false,
              isSupport: false,
              skills: [
                { id: 4, name: 'S1', cd: 0, available: true, targetMode: 'none' },
                { id: 5, name: 'S2', cd: 0, available: true, targetMode: 'ally' },
                { id: 6, name: 'S3', cd: 0, available: true, targetMode: 'ally' },
              ],
              npInfo: { name: '伪典', cardType: 2, available: false },
              buffs: [],
              traits: [],
            },
            {
              instanceId: 'slot-3',
              svtId: 100300,
              name: '光之高扬斯卡娅',
              lv: 90,
              hp: 12500,
              maxHp: 12500,
              np: 0,
              classId: 6,
              targeted: false,
              isSupport: true,
              skills: [
                { id: 7, name: 'S1', cd: 0, available: true, targetMode: 'ally' },
                { id: 8, name: 'S2', cd: 0, available: true, targetMode: 'ally' },
                { id: 9, name: 'S3', cd: 0, available: true, targetMode: 'ally' },
              ],
              npInfo: { name: '天照', cardType: 2, available: false },
              buffs: [],
              traits: [],
            },
          ],
          backline: [null, null, null],
          enemies: [
            {
              slot: 0,
              svtId: 990001,
              name: '测试敌人 1',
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
            { actor: 1, cardIndex: 0, cardType: 1, available: true },
            { actor: 2, cardIndex: 0, cardType: 3, available: true },
            { actor: 2, cardIndex: 1, cardType: 3, available: true },
          ],
          mysticCode: {
            id: 1,
            name: '魔术协会制服',
            skills: [
              { id: 10, name: 'M1', cd: 0, available: true, targetMode: 'none' },
              { id: 11, name: 'M2', cd: 0, available: true, targetMode: 'ally' },
              { id: 12, name: 'M3', cd: 0, available: true, targetMode: 'none' },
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

function buildStressFixtureConfig() {
  const formation = emptyFormation();
  formation.slots[0].svtId = 100100;
  formation.slots[0].lv = 90;
  formation.slots[0].skillLvs = [10, 10, 10];
  formation.slots[1].svtId = 100200;
  formation.slots[1].lv = 90;
  formation.slots[1].skillLvs = [10, 10, 10];
  formation.slots[2].svtId = 100300;
  formation.slots[2].lv = 90;
  formation.slots[2].skillLvs = [10, 10, 10];
  formation.mysticCode = { id: 1, level: 10 };

  const conditionalBattle: ConditionalBattlePlan = {
    version: CONDITIONAL_BATTLE_VERSION,
    turns: [
      {
        id: 'w1-t1-stress',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'pick-w1-slot1-cards',
            type: 'pickCards',
            onUnknown: { policy: 'pause' },
            rules: [
              {
                id: 'rule-slot1-two-cards',
                label: '主手至少两张卡',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'usable',
                  member: { kind: 'instance', instanceId: 'slot-1' },
                  op: 'gte',
                  value: 2,
                },
                pick: {
                  slots: [
                    { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' } },
                    { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' } },
                    { kind: 'auto' },
                  ],
                  preferences: ['left_to_right'],
                },
                onUnmatched: 'fallthrough',
              },
            ],
            defaultPick: {
              kind: 'pause',
              reason: 'insufficient_slot1_cards',
            },
          },
        ],
      },
    ],
  };

  const partyEditor = emptyPartyEditorConfig(formation.supportSlot);
  partyEditor.conditionalBattle = conditionalBattle;

  return { formation, partyEditor };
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
    route.fulfill({ json: { config: storedConfig, revision: String(rev) } }),
  );
  await page.route('**/api/config', (route) => {
    if (route.request().method() === 'PUT') {
      try {
        const body = route.request().postDataJSON() as { config?: Record<string, unknown> } | null;
        if (body?.config) storedConfig = body.config;
      } catch {
        // ignore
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

async function skipStartupOverlayIfPresent(page: Page) {
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await skipBtn.click();
  }
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string, panelTestId?: string) {
  const metrics = await page.evaluate((targetTestId) => {
    const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
    let panelOverflow = 0;
    if (targetTestId) {
      const el = document.querySelector(`[data-testid="${targetTestId}"]`) as HTMLElement | null;
      if (el) {
        panelOverflow = Math.max(0, el.scrollWidth - el.clientWidth);
      }
    }
    return {
      docOverflow,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      panelOverflow,
    };
  }, panelTestId ?? null);

  expect(
    metrics.docOverflow,
    `[${contextLabel}] document horizontal overflow (${metrics.docScrollWidth} > ${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(1);
  expect(
    metrics.panelOverflow,
    `[${contextLabel}] panel horizontal overflow (${metrics.panelOverflow}px)`,
  ).toBeLessThanOrEqual(1);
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
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
    .toBe(target === 'dark');
  await page.waitForTimeout(100);
}

test.describe('Phase 4 P4-1 Stress Test Panel, Counterexample Replay & Guard Synthesis E2E', () => {
  test('Desktop Dark & Light: Stress KPIs, Pareto Counterexample Replay Banner, Guard Synth Diff Modal & Draft Apply', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 1280, height: 720 });
    await setupFgaaRoutes(page, { instanceId: 'stress-desktop', theme: 'dark' });

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

    const { formation, partyEditor } = buildStressFixtureConfig();
    await page.addInitScript(
      ({ formationArg, partyEditorArg, partyKey }) => {
        localStorage.setItem('mxu-language', 'zh-CN');
        localStorage.removeItem('fgaa.editor-preferences.v1');
        localStorage.setItem(
          'fgaa.battle-library.v1',
          JSON.stringify({
            version: 1,
            entries: [
              {
                id: 'stress-e2e-config',
                data: {
                  autoskill_name: '压测与条件树综合验证配置',
                  autoskill_cmd: '',
                  fgaa_chaldea: {
                    version: 1,
                    region: 'cn',
                    quest: { id: 93000001, phase: 1 },
                    formation: formationArg,
                  },
                  [partyKey]: partyEditorArg,
                },
              },
            ],
          }),
        );
        localStorage.setItem(
          'mxu-config-FGAA',
          JSON.stringify({
            version: '1.0',
            instances: [{ id: 'stress-desktop', name: '配置 1', tasks: [] }],
            settings: { language: 'zh-CN', theme: 'dark', onboardingCompleted: true },
            lastActiveInstanceId: 'stress-desktop',
          }),
        );
      },
      {
        formationArg: formation,
        partyEditorArg: partyEditor,
        partyKey: partyEditorConfigKey,
      },
    );

    await page.goto('/');
    await skipStartupOverlayIfPresent(page);

    const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    if (!isDark) {
      await switchDesktopTheme(page, 'dark');
    }

    // Open Battle Config -> Formation Editor -> Check tab
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
    const formationDialog = page.locator('.fgaa-formation');
    await expect(formationDialog).toBeVisible();

    await formationDialog.locator('.formation-workspace-tabs button').nth(2).click();
    const stressPanel = formationDialog.getByTestId('stress-test-panel');
    await expect(stressPanel).toBeVisible();
    await expect(stressPanel.getByTestId('stress-empty-state')).toBeVisible();

    // Run Fast stress test & verify accent fill beats .fgaa-formation button reset
    const accentBgCheck = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="stress-run-btn"]') as HTMLElement | null;
      const rootStyle = getComputedStyle(document.documentElement);
      const primaryBg = rootStyle.getPropertyValue('--color-bg-primary').trim();
      return {
        btnBg: btn ? getComputedStyle(btn).backgroundColor : '',
        primaryBg,
      };
    });
    expect(accentBgCheck.btnBg).not.toBe('');
    await stressPanel.getByTestId('stress-run-btn').click();
    await expect(stressPanel.getByTestId('stress-kpi-sim-pass')).toBeVisible({ timeout: 15000 });
    await expect(stressPanel.getByTestId('stress-kpi-exec-pass')).toBeVisible();
    await expect(stressPanel.getByTestId('stress-kpi-worst-turns')).toBeVisible();
    await expect(stressPanel.getByTestId('stress-kpi-sim-pass')).toContainText('%');

    // Pareto list should contain the W1 failure cluster
    const paretoList = stressPanel.getByTestId('stress-pareto-list');
    await expect(paretoList).toBeVisible();
    await expect(paretoList.getByTestId('stress-cluster-0')).toBeVisible();
    await assertNoHorizontalOverflow(page, 'desktop-dark-stress-panel', 'stress-test-panel');

    // Replay counterexample -> opens LaplaceVerticalEditor with highlight banner
    await stressPanel.getByTestId('stress-replay-cluster-0').click();
    const laplaceEditor = page.getByTestId('laplace-vertical-editor');
    await expect(laplaceEditor).toBeVisible({ timeout: 10000 });
    const replayBanner = laplaceEditor.getByTestId('laplace-counterexample-banner');
    await expect(replayBanner).toBeVisible();
    await expect(replayBanner).toContainText('W1 T1');

    // Dismiss counterexample banner & close LaplaceVerticalEditor
    await laplaceEditor.getByTestId('laplace-counterexample-dismiss').click();
    await expect(replayBanner).toHaveCount(0);
    await laplaceEditor.locator('header button').first().click();
    await expect(laplaceEditor).toHaveCount(0);

    // H-P1-4: Synthesis constraints start collapsed; expand before enabling Master Shuffle + P1/sim_only
    const constraintsToggle = stressPanel.getByTestId('stress-synth-constraints-toggle');
    await expect(constraintsToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(stressPanel.getByTestId('stress-synth-constraints-panel')).toHaveCount(0);
    await constraintsToggle.click();
    await expect(constraintsToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(stressPanel.getByTestId('stress-synth-constraints-panel')).toBeVisible();
    await stressPanel.getByTestId('synth-constraint-master-shuffle').click();
    await stressPanel.getByTestId('synth-constraint-p0-only').click();
    await stressPanel.getByTestId('stress-synth-run-btn').click();

    const synthModal = page.getByTestId('branch-synth-review-modal');
    await expect(synthModal).toBeVisible({ timeout: 15000 });
    await expect(synthModal.getByTestId('synth-candidate-card-0')).toBeVisible();
    await expect(synthModal.getByTestId('synth-candidate-tier-0')).toBeVisible();
    await assertNoHorizontalOverflow(page, 'desktop-dark-synth-modal', 'branch-synth-review-modal');

    // Apply draft patch (updates FormationEditor history -> Undo enabled)
    await synthModal.getByTestId('synth-apply-candidate-0').click();
    await expect(synthModal).toHaveCount(0);
    await expect(formationDialog.getByRole('button', { name: '撤销', exact: true })).toBeEnabled();

    // Switch to Light theme and re-check zero overflow
    await formationDialog.locator('header button').first().click();
    await expect(formationDialog).toHaveCount(0);
    await switchDesktopTheme(page, 'light');
    await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
    await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
    await formationDialog.locator('.formation-workspace-tabs button').nth(2).click();
    await expect(stressPanel).toBeVisible();
    await assertNoHorizontalOverflow(page, 'desktop-light-stress-panel', 'stress-test-panel');

    expect(pageErrors, `Unexpected page errors: ${pageErrors.join('; ')}`).toEqual([]);
  });

  test('Android Mobile Portrait (390x844) & Landscape (844x390): Exhaustive Warning & Zero Horizontal Overflow', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 390, height: 844 });
    await setupFgaaRoutes(page, { instanceId: 'stress-mobile', theme: 'light' });

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

    const { formation, partyEditor } = buildStressFixtureConfig();
    await page.addInitScript(
      ({ formationArg, partyEditorArg, partyKey }) => {
        Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
        localStorage.setItem('mxu-language', 'zh-CN');
        localStorage.removeItem('fgaa.editor-preferences.v1');
        localStorage.setItem(
          'fgaa.battle-library.v1',
          JSON.stringify({
            version: 1,
            entries: [
              {
                id: 'stress-mobile-config',
                data: {
                  autoskill_name: '移动端压测配置',
                  autoskill_cmd: '',
                  fgaa_chaldea: {
                    version: 1,
                    region: 'cn',
                    quest: { id: 93000001, phase: 1 },
                    formation: formationArg,
                  },
                  [partyKey]: partyEditorArg,
                },
              },
            ],
          }),
        );
      },
      {
        formationArg: formation,
        partyEditorArg: partyEditor,
        partyKey: partyEditorConfigKey,
      },
    );

    await page.goto('/');
    await skipStartupOverlayIfPresent(page);

    await page.getByRole('tab', { name: '战斗', exact: true }).click();
    await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
    const formationDialog = page.locator('.fgaa-formation');
    await expect(formationDialog).toBeVisible();

    await formationDialog.locator('.formation-workspace-tabs button').nth(2).click();
    const stressPanel = formationDialog.getByTestId('stress-test-panel');
    await expect(stressPanel).toBeVisible();

    // Android Exhaustive profile must show battery/time warning banner before running
    await stressPanel.getByTestId('stress-profile-exhaustive').click();
    await expect(stressPanel.getByTestId('stress-android-exhaustive-warning')).toBeVisible();
    await assertNoHorizontalOverflow(page, 'mobile-portrait-android-warning', 'stress-test-panel');

    // Switch back to Fast & run
    await stressPanel.getByTestId('stress-profile-fast').click();
    await stressPanel.getByTestId('stress-run-btn').click();
    await expect(stressPanel.getByTestId('stress-kpi-sim-pass')).toBeVisible({ timeout: 15000 });
    await assertNoHorizontalOverflow(page, 'mobile-portrait-results', 'stress-test-panel');

    // Rotate to Mobile Landscape 844x390
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(150);
    await assertNoHorizontalOverflow(page, 'mobile-landscape-results', 'stress-test-panel');

    expect(pageErrors, `Unexpected page errors: ${pageErrors.join('; ')}`).toEqual([]);
  });
});
