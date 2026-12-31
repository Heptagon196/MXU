import { test, expect, type WebSocketRoute } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import zh from '../src/i18n/locales/fgaa-zh-CN';

for (const taskState of ['pending', 'stopped', 'failed'] as const) {
  test(`FGA task state ${taskState} survives backend restoration`, async ({ page }) => {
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
    await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
    await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
    await page.route('**/i18n/zh-CN.json', (route) => route.fulfill({ json: flatten(zh) }));
    await page.route('**/api/maa/state', (route) =>
      route.fulfill({
        json: {
          instances: {
            'queued-instance': {
              connected: true,
              resource_loaded: true,
              tasker_inited: true,
              is_running: taskState === 'pending',
              task_run_state: {
                statuses: { 'queued-task': taskState },
                mappings: { '8': 'queued-task' },
                pending_task_ids: [8],
                current_task_index: 0,
                overall_status:
                  taskState === 'pending'
                    ? 'Running'
                    : taskState === 'stopped'
                      ? 'Stopped'
                      : 'Failed',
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
    await page.addInitScript(() => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.setItem(
        'mxu-config-FGAA',
        JSON.stringify({
          version: '1.0',
          instances: [
            {
              id: 'queued-instance',
              name: '队列测试',
              tasks: [
                {
                  id: 'queued-task',
                  taskName: 'FGAA.FP',
                  enabled: true,
                  expanded: true,
                  optionValues: {},
                },
              ],
            },
          ],
          settings: { language: 'zh-CN' },
          lastActiveInstanceId: 'queued-instance',
        }),
      );
    });
    await page.goto('/');
    if (taskState !== 'pending') {
      await page.getByRole('button', { name: '跳过（DEV）', exact: true }).click();
      const label = taskState === 'stopped' ? '已停止' : '执行失败';
      await expect(page.getByTitle(label, { exact: true })).toBeVisible();
      await expect(
        page.getByRole('switch', { name: '限制友情点召唤次数', exact: true }),
      ).toBeEnabled();
      await page.reload();
      await expect(page.getByTitle(label, { exact: true })).toBeVisible();
      await expect(page.getByTitle(label, { exact: true })).toHaveClass(
        taskState === 'stopped' ? /bg-text-muted/ : /bg-error/,
      );
      return;
    }
    // 运行中实例自动抑制新手引导弹窗（shouldSuppressStartupPrompts），不打断运行态展示
    await expect(page.getByText(zh.queuedSnapshot, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '跳过（DEV）', exact: true })).toHaveCount(0);
    await expect(
      page.getByRole('switch', { name: '限制友情点召唤次数', exact: true }),
    ).toBeDisabled();
  });
}

test('production event batches render localized runtime state through MXU WebSocket', async ({
  page,
}) => {
  await page.route('**/api/maa/state', route => route.fulfill({ json: {
    instances: { 'runtime-fixture': { connected: true, resource_loaded: true, tasker_inited: true, is_running: false,
      task_run_state: { statuses: {}, mappings: {}, pending_task_ids: [], current_task_index: 0, overall_status: 'Idle' } } },
    cached_adb_devices: [], cached_win32_windows: [], cached_wlroots_sockets: [], cached_gamescope_instances: [],
  } }));
  await page.route('**/api/maa/instances/*/screenshot', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#243040"/><rect x="120" y="70" width="80" height="40" fill="#64748b"/></svg>',
  }));
  await page.route('**/api/maa/instances/*/screenshot/*', route => route.fulfill({ json: {} }));
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/api/ws', (ws) => {
    socket = ws;
  });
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
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
  await page.route('**/i18n/zh-CN.json', (route) => route.fulfill({ json: flatten(zh) }));
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'mxu-config-FGAA',
      JSON.stringify({
        version: '1.0',
        instances: [{ id: 'runtime-fixture', name: '运行测试', tasks: [] }],
        settings: { language: 'zh-CN' },
        lastActiveInstanceId: 'runtime-fixture',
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
  });
  await page.goto('/');
  await page.getByRole('button', { name: '跳过（DEV）', exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const config = JSON.parse(localStorage.getItem('mxu-config-FGAA') ?? '{}');
        return config.instances?.[0]?.id ?? null;
      }),
    )
    .not.toBeNull();
  const instanceId = await page.evaluate(
    () => JSON.parse(localStorage.getItem('mxu-config-FGAA')!).instances[0].id as string,
  );
  await expect.poll(() => Boolean(socket)).toBe(true);
  const runId = '12345678-1234-1234-1234-123456789abc';
  const event = (name: string, sequence: number, payload: object) =>
    JSON.stringify({
      protocol: 1,
      event: name,
      sequence,
      payload,
      runId,
      nativeTaskId: 5,
      time: '2026-10-26T00:00:00Z',
    });
  const send = (line: string) =>
    socket!.send(
      JSON.stringify({
        type: 'maa-agent-output',
        payload: { instance_id: instanceId, stream: 'stdout', line },
      }),
    );
  send(event('started', 1, { taskId: '友情池测试', mode: 'FP' }));
  const status = page.getByRole('region', { name: 'FGA 任务状态' });
  await expect(status.getByText('运行中', { exact: true })).toBeVisible();
  if (await page.getByTitle('开始实时流', { exact: true }).count())
    await page.getByTitle('开始实时流', { exact: true }).click();
  await expect(page.getByAltText('Screenshot').first()).toBeVisible();
  send(event('highlight', 2, { x: 120, y: 70, width: 80, height: 40, color: 'Success', durationMs: 1200 }));
  const overlay = page.getByTestId('fgaa-runtime-highlights');
  await expect(overlay).toHaveAttribute('viewBox', '0 0 800 600');
  await expect(overlay.locator('rect')).toHaveAttribute('x', '120');
  await expect(overlay).toHaveCSS('pointer-events', 'none');
  await page.screenshot({ path: 'test-results/fgaa-runtime-highlight.png', fullPage: true });
  await expect(overlay).toHaveCount(0);
  send(event('highlight', 3, { x: 120, y: 70, width: 80, height: 40, color: 'Error', durationMs: 10000 }));
  await expect(overlay).toBeVisible();
  await page.getByTitle('全屏显示', { exact: true }).click();
  await expect(overlay).toHaveCount(2);
  const fullImage = await page.getByAltText('Screenshot').last().boundingBox();
  const fullOverlay = await overlay.last().boundingBox();
  expect(fullImage).not.toBeNull();
  expect(fullOverlay).not.toBeNull();
  for (const key of ['x', 'y', 'width', 'height'] as const)
    expect(Math.abs(fullImage![key] - fullOverlay![key])).toBeLessThan(1);
  await page.screenshot({ path: 'test-results/fgaa-runtime-highlight-fullscreen.png' });
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(1);
  send(
    [
      event('notify', 4, { code: 'BetweenRuns', runs: 4, refills: 2, ceDrops: 1 }),
      event('finished', 5, {
        status: 'attention',
        reason: 'inventory_full',
        details: {
          battle: {
            runs: 4,
            refills: 2,
            ceDrops: 1,
            withdraws: 0,
            totalTimeMs: 240000,
            averageTimeMs: 60000,
            minTurns: 3,
            maxTurns: 5,
            averageTurns: 3.75,
            materials: { Proof: 7, FutureMaterial: 2 },
          },
        },
      }),
    ].join('\n'),
  );
  await expect(status.getByText('需要处理', { exact: true })).toBeVisible();
  await expect(overlay).toHaveCount(0);
  await expect(status.getByText('背包已满', { exact: true })).toBeVisible();
  const reportToggle = status.getByTestId('runtime-report-toggle-btn');
  await expect(reportToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(status.getByTestId('runtime-run-report-panel')).toHaveCount(0);
  await reportToggle.click();
  await expect(status.getByTestId('runtime-run-report-panel')).toBeVisible();
  const statistic = (label: string) =>
    status
      .locator('dl > div')
      .filter({ has: page.locator('dt', { hasText: label }) })
      .locator('dd');
  await expect(statistic('完成局数')).toHaveText('4');
  await expect(statistic('平均每局耗时')).toHaveText('0:01:00');
  await expect(statistic('平均回合')).toHaveText('3.75');
  await expect(statistic('最少回合')).toHaveText('3');
  await expect(statistic('FutureMaterial')).toHaveText('2');
  await expect(status.getByText('英雄之证', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/fgaa-battle-statistics.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileSkip = page.getByRole('button', { name: '跳过（DEV）', exact: true });
  if (await mobileSkip.isVisible().catch(() => false)) await mobileSkip.click();
  await expect(statistic('平均回合')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: 'test-results/fgaa-battle-statistics-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1360, height: 900 });
  await status.getByText('运行记录（1）', { exact: true }).click();
  await expect(
    status.getByText('完成 4 轮，补充 2 次，礼装掉落 1 张', { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: 'test-results/fgaa-runtime.png', fullPage: true });
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await expect(status).toBeHidden();
  await page.getByRole('tab', { name: '自动化', exact: true }).click();
  await expect(status.getByText('背包已满', { exact: true })).toBeVisible();
  const emptyRun = '32345678-1234-1234-1234-123456789abc';
  send(
    JSON.stringify({
      ...JSON.parse(event('started', 1, { taskId: '零局测试', mode: 'Battle' })),
      runId: emptyRun,
    }),
  );
  await expect(reportToggle).toHaveCount(0);
  send(
    JSON.stringify({
      ...JSON.parse(
        event('finished', 2, {
          status: 'stopped',
          reason: 'cancelled',
          details: {
            battle: {
              runs: 0,
              refills: 0,
              ceDrops: 0,
              withdraws: 0,
              totalTimeMs: 2000,
              averageTimeMs: null,
              minTurns: 2147483647,
              maxTurns: 0,
              averageTurns: null,
              materials: {},
            },
          },
        }),
      ),
      runId: emptyRun,
    }),
  );
  await expect(reportToggle).toHaveAttribute('aria-expanded', 'false');
  await reportToggle.click();
  await expect(statistic('最少回合')).toHaveText('暂无数据');
  await expect(statistic('最多回合')).toHaveText('暂无数据');
  await expect(statistic('平均每局耗时')).toHaveText('暂无数据');
  await expect(statistic('总耗时')).toHaveText('0:00:02');
  await expect(status.getByText('无素材掉落记录', { exact: true })).toBeVisible();
  await expect(status.getByText('2147483647')).toHaveCount(0);
  const interrupted = '22345678-1234-1234-1234-123456789abc';
  const pauseRun = '42345678-1234-1234-1234-123456789abc';
  const pauseEvent = (name: string, sequence: number, payload: object) =>
    send(JSON.stringify({ ...JSON.parse(event(name, sequence, payload)), runId: pauseRun }));
  pauseEvent('started', 1, { taskId: '暂停测试', mode: 'Battle' });
  await status.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(status.getByRole('alert')).toHaveText(zh.runtime.controlFailed);
  await expect(status.getByText('运行中', { exact: true })).toBeVisible();
  const controls: unknown[] = [];
  await page.exposeFunction('recordPauseControl', (args: unknown) => controls.push(args));
  await page.evaluate(() => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {
      invoke: async (command: string, args: unknown) => {
        if (!['fgaa_set_paused', 'fgaa_set_stop_after_run'].includes(command)) throw new Error(`Unexpected command: ${command}`);
        await (window as unknown as { recordPauseControl: (args: unknown) => Promise<void> }).recordPauseControl(args);
      },
    } });
  });
  const pauseBtn = status.getByTestId('runtime-pause-btn');
  const stopAfterBtn = status.getByTestId('runtime-stop-after-run-btn');
  await pauseBtn.click();
  await expect(status.getByRole('button', { name: zh.runtime.controlPending })).toBeDisabled();
  await expect(status.getByText('运行中', { exact: true })).toBeVisible();
  await expect.poll(() => controls).toEqual([{ instanceId, nativeTaskId: 5, paused: true }]);
  pauseEvent('runState', 2, { state: 'paused' });
  await expect(pauseBtn).toBeEnabled();
  await expect(pauseBtn).toContainText('继续');
  await expect(status.getByTestId('runtime-paused-badge')).toHaveText('已暂停');
  await pauseBtn.click();
  await expect.poll(() => controls.length).toBe(2);
  expect(controls[1]).toEqual({ instanceId, nativeTaskId: 5, paused: false });
  pauseEvent('runState', 3, { state: 'running' });
  await expect(pauseBtn).toBeEnabled();
  await expect(pauseBtn).toHaveText('暂停');
  pauseEvent('runState', 4, { state: 'paused' });
  await expect(stopAfterBtn).toHaveText(zh.runtime.stopAfterRun);
  await stopAfterBtn.click();
  await expect(status.getByRole('button', { name: zh.runtime.controlPending })).toBeDisabled();
  await expect.poll(() => controls.length).toBe(3);
  expect(controls[2]).toEqual({ instanceId, nativeTaskId: 5, enabled: true });
  await expect(status.getByRole('status').getByText('已暂停', { exact: true }).first()).toBeVisible();
  pauseEvent('runOptions', 5, { stopAfterRun: true });
  await expect(stopAfterBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(stopAfterBtn).toContainText(zh.runtime.cancelStopAfterRun);
  await expect(status.getByTestId('runtime-stop-after-run-badge')).toHaveText('已预约');
  await stopAfterBtn.click();
  await expect.poll(() => controls.length).toBe(4);
  expect(controls[3]).toEqual({ instanceId, nativeTaskId: 5, enabled: false });
  pauseEvent('runOptions', 6, { stopAfterRun: false });
  await expect(stopAfterBtn).toBeEnabled();
  await expect(stopAfterBtn).toHaveText(zh.runtime.stopAfterRun);
  pauseEvent('finished', 7, { status: 'stopped', reason: 'cancelled', details: {} });
  await expect(pauseBtn).toHaveCount(0);
  await expect(stopAfterBtn).toHaveCount(0);
  await expect(status.getByTestId('runtime-status-dismiss-btn')).toBeVisible();
  pauseEvent('runState', 8, { state: 'running' });
  await expect(status.getByText('已停止', { exact: true })).toBeVisible();
  await page.evaluate(() => Reflect.deleteProperty(window, '__TAURI_INTERNALS__'));
  send(
    JSON.stringify({
      ...JSON.parse(event('started', 1, { taskId: '中断测试', mode: 'FP' })),
      runId: interrupted,
    }),
  );
  await expect(status.getByText('运行中', { exact: true })).toBeVisible();
  socket!.send(
    JSON.stringify({
      type: 'maa-agent-output',
      payload: {
        instance_id: instanceId,
        stream: 'fgaa-output-closed',
        line: JSON.stringify({ runId: interrupted, nativeTaskId: 5 }),
      },
    }),
  );
  await expect(
    status.getByText('执行器输出已中断，未收到任务结束结果', { exact: true }),
  ).toBeVisible();
  const failureRun = '52345678-1234-1234-1234-123456789abc';
  const failureEvent = (name: string, sequence: number, payload: object) => send(JSON.stringify({
    ...JSON.parse(event(name, sequence, payload)), runId: failureRun,
  }));
  failureEvent('started', 1, { taskId: '权限错误测试', mode: 'Battle' });
  const failureMessage = 'Accessibility input permission unavailable; reconnect before starting\n<img src=x onerror=alert(1)>\n' + 'x'.repeat(4200);
  failureEvent('finished', 2, { status: 'failed', reason: 'execution_error', details: { message: failureMessage } });
  await expect(status.getByTestId('runtime-status-ai-review-btn')).toBeVisible();
  await expect(reportToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(status.getByTestId('runtime-run-report-panel')).toHaveCount(0);
  await reportToggle.click();
  const failureAlert = status.getByTestId('runtime-run-report-panel').getByRole('alert');
  await expect(failureAlert.locator('p')).toHaveText(failureMessage.slice(0, 4096));
  await expect(failureAlert.locator('img')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/fgaa-runtime-error-mobile.png', fullPage: true });
  send(JSON.stringify({ ...JSON.parse(event('started', 1, { taskId: '恢复后任务', mode: 'Battle' })),
    runId: '62345678-1234-1234-1234-123456789abc' }));
  await expect(reportToggle).toHaveCount(0);
  await expect(status.getByText('运行中', { exact: true })).toBeVisible();
  const navigationEvent = (name: string, sequence: number, payload: object) => send(JSON.stringify({
    ...JSON.parse(event(name, sequence, payload)), runId: '72345678-1234-1234-1234-123456789abc',
  }));
  navigationEvent('started', 1, { taskId: '定位进度', mode: 'Navigate' });
  navigationEvent('log', 2, { code: 'NavigationClick', evidence: 'quest:xa-free:0.99' });
  await expect(status.getByRole('status')).toContainText(zh.runtime.messageCodes.NavigationClick);
  navigationEvent('log', 3, { code: 'NavigationWaiting' });
  await expect(status.getByRole('status')).toContainText(zh.runtime.messageCodes.NavigationWaiting);
  await expect(status.getByRole('status')).not.toContainText(zh.runtime.messageCodes.NavigationClick);
  navigationEvent('finished', 4, { status: 'completed', reason: 'quest_located', details: {} });
  await expect(status.getByRole('status')).not.toContainText(zh.runtime.messageCodes.NavigationWaiting);
  await expect(status.getByRole('status')).toContainText(zh.runtime.reasons.quest_located);
  const blockedEvent = (name: string, sequence: number, payload: object) => send(JSON.stringify({
    ...JSON.parse(event(name, sequence, payload)), runId: '82345678-1234-1234-1234-123456789abc',
  }));
  blockedEvent('started', 1, { taskId: '定位失败', mode: 'Battle' });
  const evidence = '<img src=x onerror=alert(1)>\n' + 'f'.repeat(4200);
  blockedEvent('finished', 2, { status: 'attention', reason: 'quest_unavailable', details: { evidence, navigationImage: 'a'.repeat(64) } });
  await expect(status.getByRole('status')).toContainText(zh.runtime.reasons.quest_unavailable);
  const diagnostics = status.getByTestId('runtime-navigation-diagnostic-summary');
  await expect(reportToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(diagnostics).toHaveCount(0);
  await reportToggle.click();
  await expect(diagnostics).toBeVisible();
  await expect(diagnostics).toContainText(zh.runtime.reasons.quest_unavailable);
  await expect(diagnostics).toContainText(evidence.slice(0, 96));
  await expect(diagnostics.getByTestId('runtime-copy-nav-diagnostic-btn')).toBeVisible();
  await expect(diagnostics.locator('img')).toHaveCount(0);
  await diagnostics.getByText(zh.runtime.navigationImage, { exact: true }).click();
  await expect(diagnostics.getByText(zh.runtime.navigationImageUnavailable, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const missingEvent = (name: string, sequence: number, payload: object) => send(JSON.stringify({
    ...JSON.parse(event(name, sequence, payload)), runId: '92345678-1234-1234-1234-123456789abc',
  }));
  missingEvent('started', 1, { taskId: '缺少路线', mode: 'Navigate' });
  await expect(diagnostics).toHaveCount(0);
  missingEvent('finished', 2, { status: 'attention', reason: 'navigation_resource_missing', details: {region:'cn',questId:93000002,phase:3} });
  await expect(status.getByRole('status')).toContainText(zh.runtime.reasons.navigation_resource_missing);
  await expect(reportToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(diagnostics).toHaveCount(0);
  await reportToggle.click();
  await expect(diagnostics).toContainText('93000002');
  await page.screenshot({path:'test-results/fgaa-navigation-diagnostics-mobile.png',fullPage:true});

});
