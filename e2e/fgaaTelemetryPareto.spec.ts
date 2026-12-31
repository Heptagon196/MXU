import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import { defaultSlotMeta, emptyExtendedSupportCriteria } from '../src/fgaa/partyEditorConfig';
import zh from '../src/i18n/locales/fgaa-zh-CN';
import type {
  RunBreakdownRecord,
  SupportLiquidityProfile,
  SupportLiquidityDrawRecord,
} from '../src/fgaa/telemetry/types';

function flattenTranslations(
  value: object,
  prefix = '',
  output: Record<string, string> = {},
): Record<string, string> {
  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof item === 'string') output[name] = item;
    else flattenTranslations(item as object, name, output);
  }
  return output;
}

function buildSeedRuns(nowMs: number): RunBreakdownRecord[] {
  const runs: RunBreakdownRecord[] = [];
  // Plan A: 6-bonus slow team (~145s mean) on windows_emu, including 1 contaminated run (260s)
  for (let i = 0; i < 6; i += 1) {
    runs.push({
      schemaVersion: 1,
      runId: `planA-win-${i}`,
      profileId: 'default',
      server: 'CN',
      deviceClass: 'windows_emu',
      questId: '9400001',
      planId: 'plan-a',
      planFingerprint: 'fp-a-1',
      startedAt: nowMs - (20 - i) * 60_000,
      outcome: 'completed',
      contaminated: false,
      turnsActual: 3,
      turnsPlanned: 3,
      supportRefreshCount: 2,
      supportScrollCount: 4,
      phasesMs: {
        navigation: i === 0 ? 4000 : 0,
        supportSearch: 28_000,
        skillPhase: 36_000,
        attackAndNp: 58_000,
        followupExtra: 5_000,
        settlement: 18_000,
      },
    });
  }
  // Contaminated paused run for Plan A (should be excluded from clean mean!)
  runs.push({
    schemaVersion: 1,
    runId: 'planA-win-paused',
    profileId: 'default',
    server: 'CN',
    deviceClass: 'windows_emu',
    questId: '9400001',
    planId: 'plan-a',
    planFingerprint: 'fp-a-1',
    startedAt: nowMs - 10 * 60_000,
    outcome: 'manual_takeover',
    contaminated: true,
    turnsActual: 4,
    turnsPlanned: 3,
    supportRefreshCount: 1,
    supportScrollCount: 2,
    phasesMs: {
      navigation: 0,
      supportSearch: 120_000,
      skillPhase: 40_000,
      attackAndNp: 60_000,
      followupExtra: 20_000,
      settlement: 20_000,
    },
  });

  // Also add android_local runs for deviceClass switcher verification
  for (let i = 0; i < 3; i += 1) {
    runs.push({
      schemaVersion: 1,
      runId: `planA-android-${i}`,
      profileId: 'default',
      server: 'CN',
      deviceClass: 'android_local',
      questId: '9400001',
      planId: 'plan-a',
      planFingerprint: 'fp-a-1',
      startedAt: nowMs - (8 - i) * 60_000,
      outcome: 'completed',
      contaminated: false,
      turnsActual: 3,
      turnsPlanned: 3,
      supportRefreshCount: 1,
      supportScrollCount: 2,
      phasesMs: {
        navigation: 0,
        supportSearch: 15_000,
        skillPhase: 30_000,
        attackAndNp: 52_000,
        followupExtra: 0,
        settlement: 15_000,
      },
    });
  }

  // Plan B: 5-bonus fast team (~92s mean) on windows_emu
  for (let i = 0; i < 6; i += 1) {
    runs.push({
      schemaVersion: 1,
      runId: `planB-win-${i}`,
      profileId: 'default',
      server: 'CN',
      deviceClass: 'windows_emu',
      questId: '9400001',
      planId: 'plan-b',
      planFingerprint: 'fp-b-1',
      startedAt: nowMs - (15 - i) * 60_000,
      outcome: 'completed',
      contaminated: false,
      turnsActual: 3,
      turnsPlanned: 3,
      supportRefreshCount: 0,
      supportScrollCount: 1,
      phasesMs: {
        navigation: 0,
        supportSearch: 6_000,
        skillPhase: 20_000,
        attackAndNp: 50_000,
        followupExtra: 0,
        settlement: 16_000,
      },
    });
  }

  // Plan C: 5-bonus slow team (~160s mean) — strictly dominated by Plan B
  for (let i = 0; i < 5; i += 1) {
    runs.push({
      schemaVersion: 1,
      runId: `planC-win-${i}`,
      profileId: 'default',
      server: 'CN',
      deviceClass: 'windows_emu',
      questId: '9400001',
      planId: 'plan-c',
      planFingerprint: 'fp-c-1',
      startedAt: nowMs - (12 - i) * 60_000,
      outcome: 'completed',
      contaminated: false,
      turnsActual: 4,
      turnsPlanned: 3,
      supportRefreshCount: 3,
      supportScrollCount: 5,
      phasesMs: {
        navigation: 0,
        supportSearch: 35_000,
        skillPhase: 35_000,
        attackAndNp: 58_000,
        followupExtra: 14_000,
        settlement: 18_000,
      },
    });
  }

  return runs;
}

function buildSeedLiquidity(nowMs: number, drawCount: number): SupportLiquidityProfile {
  const recentDraws: SupportLiquidityDrawRecord[] = [];
  for (let i = 0; i < drawCount; i += 1) {
    // Only 2 of 20 draws have NP3 + MLB CE (10% hit rate), while 12 of 20 have NP2 + MLB CE (60% hit rate!)
    const isNp3 = i < 2;
    const isNp2 = i >= 2 && i < 12;
    recentDraws.push({
      observedAt: nowMs - (drawCount - i) * 3_600_000,
      drawKind: 'independent_draw',
      matchedBucketKeys: [`bucket-${i}`],
      rows: [
        {
          servantId: 504500,
          formId: '0',
          ceId: 940010,
          ceMlb: true,
          npBucket: isNp3 ? 3 : isNp2 ? 2 : 1,
          skill10Mask: 7,
          append2Ten: true,
          classBoardBucket: 1500,
          grandBoardBucket: null,
        },
      ],
    });
  }

  return {
    schemaVersion: 1,
    updatedAt: nowMs,
    pools: {
      'CN::default::ALL': {
        classTab: 'ALL',
        totalIndependentDraws: drawCount,
        totalCachedReuses: drawCount >= 15 ? 36 : 20,
        forcedResetCount: 0,
        recentEwmaDraws: drawCount,
        lastEwmaUpdatedAt: nowMs,
        lastListSnapshotDigest: 'digest-latest',
        lastTopRowDigests: ['row-a', 'row-b'],
        currentReuseStreak: 4,
        completedReuseStreaks: 5,
        avgReuseStreak: 4.0,
        avgScanDurationMs: 4000,
        recentDraws,
        buckets: {},
      },
    },
  };
}

function buildBattleLibrarySeed() {
  return {
    version: 1,
    entries: [
      {
        id: 'plan-a',
        data: {
          autoskill_name: '6加成慢队A',
          autoskill_cmd: 'a1,b1,c1,4,5,6',
          battle_config_server: 'Cn',
          fgaa_pareto: {
            apCost: 40,
            bonusCeCount: 6,
            baseDropsPerRun: 1,
            boxesPerRun: 1.6,
            bondPerRun: 1098,
            questId: '9400001',
          },
          fgaa_chaldea: {
            version: 1,
            region: 'cn',
            quest: { id: 9400001, phase: null },
          },
          fgaa_party_editor: {
            version: 1,
            slots: defaultSlotMeta(2),
            supportSource: 'custom',
            customSupportCriteria: emptyExtendedSupportCriteria({
              memberType: 'player_support',
              servantId: 504500,
              minNpLevel: 3,
              minSkillLevels: [10, 10, 10],
              minAppendLevels: [null, 10, null, null, null],
              classTab: 'all',
              normalCeCandidates: [{ ceId: 940010, requireMlb: true }],
            }),
          },
        },
      },
      {
        id: 'plan-b',
        data: {
          autoskill_name: '5加成快队B',
          autoskill_cmd: 'a1,4,5,6',
          battle_config_server: 'Cn',
          fgaa_pareto: {
            apCost: 40,
            bonusCeCount: 5,
            baseDropsPerRun: 1,
            boxesPerRun: 1.4,
            bondPerRun: 915,
            questId: '9400001',
          },
          fgaa_chaldea: {
            version: 1,
            region: 'cn',
            quest: { id: 9400001, phase: null },
          },
        },
      },
      {
        id: 'plan-c',
        data: {
          autoskill_name: '5加成慢队C',
          autoskill_cmd: 'a1,b1,c1,x12,4,5,6',
          battle_config_server: 'Cn',
          fgaa_pareto: {
            apCost: 40,
            bonusCeCount: 5,
            baseDropsPerRun: 1,
            boxesPerRun: 1.4,
            bondPerRun: 915,
            questId: '9400001',
          },
          fgaa_chaldea: {
            version: 1,
            region: 'cn',
            quest: { id: 9400001, phase: null },
          },
        },
      },
      {
        id: 'plan-d',
        data: {
          autoskill_name: '估算模式新队D',
          autoskill_cmd: 'a1,b1,4,5,6',
          battle_config_server: 'Cn',
          fgaa_pareto: {
            apCost: 40,
            bonusCeCount: 5,
            baseDropsPerRun: 1,
            boxesPerRun: 1.4,
            bondPerRun: 915,
            questId: '9400001',
          },
          fgaa_chaldea: {
            version: 1,
            region: 'cn',
            quest: { id: 9400001, phase: null },
          },
        },
      },
    ],
  };
}

async function setupCommonRoutes(page: Page) {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
  await page.route('**/i18n/zh-CN.json', (route) =>
    route.fulfill({ json: flattenTranslations(zh) }),
  );
  await page.route('**/api/config', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/maa/state', (route) =>
    route.fulfill({
      json: {
        instances: {
          'telemetry-instance': {
            connected: true,
            resource_loaded: true,
            tasker_inited: true,
            is_running: false,
            task_run_state: {
              statuses: {},
              mappings: {},
              pending_task_ids: [],
              current_task_index: 0,
              overall_status: 'Idle',
            },
          },
        },
        cached_adb_devices: [],
        cached_win32_windows: [],
        cached_wlroots_sockets: [],
        cached_gamescope_instances: [],
      },
    }),
  );
}

async function dismissDevStartup(page: Page) {
  const skipBtn = page.getByRole('button', { name: '跳过（DEV）', exact: true });
  await skipBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
  }
  const chaldeaSkip = page.locator('#fgaa-chaldea-startup-skip');
  if (await chaldeaSkip.isVisible({ timeout: 1000 }).catch(() => false)) {
    await chaldeaSkip.click();
  }
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `${contextLabel}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test('P4-3 full UI flow: flame bar, liquidity guard & relaxation, Pareto comparison, Data & Privacy clear, and Light/Dark multi-viewport checks', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const nowMs = Date.now();
  const seedRuns = buildSeedRuns(nowMs);
  const seedLiquidityReady = buildSeedLiquidity(nowMs, 20);
  const seedLibrary = buildBattleLibrarySeed();

  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/api/ws', (ws) => {
    socket = ws;
  });
  await setupCommonRoutes(page);

  await page.addInitScript(
    ({ runs, liquidity, library }) => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.setItem(
        'mxu-config-FGAA',
        JSON.stringify({
          version: '1.0',
          instances: [{ id: 'telemetry-instance', name: '遥测实例', tasks: [] }],
          settings: { language: 'zh-CN', theme: 'light' },
          lastActiveInstanceId: 'telemetry-instance',
        }),
      );
      localStorage.setItem('fgaa.battle-library.v1', JSON.stringify(library));
      localStorage.setItem('fgaa.telemetry.runs.v1', JSON.stringify(runs));
      localStorage.setItem('fgaa.telemetry.liquidity.v1', JSON.stringify(liquidity));
    },
    { runs: seedRuns, liquidity: seedLiquidityReady, library: seedLibrary },
  );

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await dismissDevStartup(page);

  // =========================================================================
  // (a) BattleRunStatistics 6-phase flame bar + deviceClass + contaminated badge
  // =========================================================================
  await expect.poll(() => Boolean(socket)).toBe(true);
  const instanceId = await page.evaluate(
    () => JSON.parse(localStorage.getItem('mxu-config-FGAA')!).instances[0].id as string,
  );
  const sendWs = (eventName: string, sequence: number, payload: object) => {
    const line = JSON.stringify({
      protocol: 1,
      event: eventName,
      sequence,
      payload,
      runId: '12345678-1234-1234-1234-123456789abc',
      nativeTaskId: 10,
      time: new Date(nowMs).toISOString(),
    });
    socket!.send(
      JSON.stringify({
        type: 'maa-agent-output',
        payload: { instance_id: instanceId, stream: 'stdout', line },
      }),
    );
  };
  sendWs('started', 1, { taskId: 'plan-a', mode: 'Battle' });
  sendWs('finished', 2, {
    status: 'completed',
    reason: 'completed',
    details: {
      battle: {
        runs: 6,
        withdraws: 0,
        refills: 1,
        ceDrops: 0,
        totalTimeMs: 870_000,
        averageTimeMs: 145_000,
        minTurns: 3,
        maxTurns: 3,
        averageTurns: 3,
        materials: {},
      },
    },
  });

  // H-P0-4: Run breakdown flame bar lives inside the collapsible run report panel (collapsed by default)
  const reportToggle = page.getByTestId('runtime-report-toggle-btn');
  await expect(reportToggle).toBeVisible();
  await expect(reportToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('fgaa-run-breakdown-flame-bar')).toHaveCount(0);
  await reportToggle.click();

  const flameBar = page.getByTestId('fgaa-run-breakdown-flame-bar');
  await expect(flameBar).toBeVisible();
  await expect(page.getByTestId('fgaa-flame-contaminated-badge')).toBeVisible();
  await expect(page.getByTestId('fgaa-flame-bar-track')).toBeVisible();
  // Switch deviceClass to android_local and verify clean average updates from ~145s to ~112s
  await expect(page.getByTestId('flame-device-tab-android_local')).toBeVisible();
  await page.getByTestId('flame-device-tab-android_local').click();
  await expect(page.getByTestId('fgaa-flame-clean-avg')).toContainText('112');
  await page.getByTestId('fgaa-flame-trend-toggle').click();
  await expect(page.getByTestId('fgaa-flame-trend-panel')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'Runtime flame bar desktop light');

  // =========================================================================
  // (b) FormationSupportFilter -> SupportLiquidityBar (>=15 draws + relaxation)
  // =========================================================================
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  // B-P0-2: Pareto comparison entry lives inside the list "More" menu
  await page.getByTestId('battle-library-list-more-btn').click();
  await expect(page.getByTestId('battle-library-pareto-btn')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const formationDialog = page.locator('.fgaa-formation');
  await expect(formationDialog).toBeVisible();
  await formationDialog.locator('.formation-position').first().click();
  await formationDialog.locator('.formation-member-tabs button[role="tab"]').nth(3).click();

  const liqBar = page.getByTestId('support-liquidity-bar');
  await expect(liqBar).toBeVisible();
  await expect(liqBar).toHaveAttribute('data-status', 'ready');
  await expect(page.getByTestId('support-liquidity-hit-rate')).toContainText('%');
  // H-P1-4: Secondary liquidity breakdown metrics (including cached reuse) start collapsed
  const liqDetailsToggle = page.getByTestId('support-liquidity-details-toggle');
  await expect(liqDetailsToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('support-liquidity-reuse-note')).toHaveCount(0);
  await liqDetailsToggle.click();
  await expect(liqDetailsToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('support-liquidity-reuse-note')).toContainText('缓存复用');

  // Expand relaxation suggestions & manually apply minNpLevel relaxation
  await page.getByTestId('support-liquidity-relax-toggle').click();
  await expect(page.getByTestId('support-liquidity-relax-panel')).toBeVisible();
  const applyNpBtn = page.getByTestId('support-relax-apply-minNpLevel').first();
  await expect(applyNpBtn).toBeVisible();
  const beforeHitText = await page.getByTestId('support-liquidity-hit-rate').textContent();
  await applyNpBtn.click();
  await expect
    .poll(() => page.getByTestId('support-liquidity-hit-rate').textContent())
    .not.toBe(beforeHitText);
  await assertNoHorizontalOverflow(page, 'Formation support liquidity desktop');

  // Close FormationEditor
  await formationDialog.locator('header button.confirm').click();
  await expect(formationDialog).toHaveCount(0);

  // =========================================================================
  // (c) BattleLibraryPage -> ParetoComparisonModal (6-bonus vs 5-bonus vs dominated + estimated)
  // =========================================================================
  await page.getByTestId('battle-library-list-more-btn').click();
  await page.getByTestId('battle-library-pareto-btn').click();
  const paretoModal = page.getByTestId('fgaa-pareto-modal');
  await expect(paretoModal).toBeVisible();

  // Plan A (6-bonus, 145s) & Plan B (5-bonus, 92s) both on frontier; Plan C (5-bonus, 160s) dominated
  await expect(page.getByTestId('pareto-row-plan-a')).toHaveAttribute('data-frontier', 'true');
  await expect(page.getByTestId('pareto-row-plan-b')).toHaveAttribute('data-frontier', 'true');
  await expect(page.getByTestId('pareto-row-plan-c')).toHaveAttribute('data-frontier', 'false');
  await expect(
    page.getByTestId('pareto-row-plan-d').getByTestId('pareto-source-badge-plan-d'),
  ).toContainText('估算模式');
  await expect(page.getByTestId('pareto-sprint-summary')).toContainText('5加成快队B');

  // Verify Dark mode + Mobile 390x844 & Landscape 844x390 zero overflow inside Pareto Modal
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await assertNoHorizontalOverflow(page, 'Pareto modal desktop dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('pareto-card-plan-a')).toBeVisible();
  await assertNoHorizontalOverflow(page, 'Pareto modal mobile portrait dark');
  await page.setViewportSize({ width: 844, height: 390 });
  await assertNoHorizontalOverflow(page, 'Pareto modal mobile landscape dark');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press('Escape');
  await expect(paretoModal).toHaveCount(0);

  // =========================================================================
  // (d) Settings -> Maintenance -> Data & Privacy one-click clear + ConfirmDialog
  // =========================================================================
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page
    .locator('#fgaa-page-settings')
    .getByRole('navigation', { name: '设置', exact: true })
    .getByRole('button', { name: '下载与维护', exact: true })
    .click();
  await page.locator('#settings-sub-fgaa-privacy').click();
  const privacyPane = page.getByTestId('fgaa-data-privacy-settings');
  await expect(privacyPane).toBeVisible();
  await expect(page.getByTestId('privacy-stat-runs')).not.toHaveText('0');
  await expect(page.getByTestId('privacy-stat-draws')).toHaveText('20');
  await assertNoHorizontalOverflow(page, 'Data & Privacy settings desktop dark');

  await page.getByTestId('privacy-clear-all-btn').click();
  const confirmDialog = page.getByRole('dialog', { name: /确认清空全部统计记录/ });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: '确认清空', exact: true }).click();

  await expect(page.getByTestId('privacy-stat-runs')).toHaveText('0');
  await expect(page.getByTestId('privacy-stat-draws')).toHaveText('0');
  // Verify Battle Library was NOT touched
  const libraryAfterClear = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('fgaa.battle-library.v1') ?? '{"entries":[]}'),
  );
  expect(libraryAfterClear.entries.length).toBe(4);
});

test('SupportLiquidityBar strictly guards < 15 independent draws (never fakes 0%)', async ({
  page,
}) => {
  const nowMs = Date.now();
  const seedLiquidityInsufficient = buildSeedLiquidity(nowMs, 6);
  const seedLibrary = buildBattleLibrarySeed();

  await setupCommonRoutes(page);
  await page.addInitScript(
    ({ liquidity, library }) => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.setItem(
        'mxu-config-FGAA',
        JSON.stringify({
          version: '1.0',
          instances: [{ id: 'telemetry-instance', name: '遥测实例', tasks: [] }],
          settings: { language: 'zh-CN', theme: 'light' },
          lastActiveInstanceId: 'telemetry-instance',
        }),
      );
      localStorage.setItem('fgaa.battle-library.v1', JSON.stringify(library));
      localStorage.setItem('fgaa.telemetry.liquidity.v1', JSON.stringify(liquidity));
    },
    { liquidity: seedLiquidityInsufficient, library: seedLibrary },
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await dismissDevStartup(page);

  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '全屏编辑编队', exact: true }).click();
  const formationDialog = page.locator('.fgaa-formation');
  await expect(formationDialog).toBeVisible();
  await formationDialog.locator('.formation-position').first().click();
  await formationDialog.locator('.formation-member-tabs button[role="tab"]').nth(3).click();

  const liqBar = page.getByTestId('support-liquidity-bar');
  await expect(liqBar).toBeVisible();
  await expect(liqBar).toHaveAttribute('data-status', 'insufficient_samples');
  await expect(page.getByTestId('support-liquidity-insufficient-title')).toContainText('6 次换池');
  await expect(page.getByTestId('support-liquidity-hit-rate')).toHaveCount(0);
  await assertNoHorizontalOverflow(page, 'Support liquidity insufficient mobile portrait');
});
