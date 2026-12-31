import { test, expect, type WebSocketRoute } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';

test('capture completion opens naming, saves selected images and keeps failed candidates', async ({
  page,
}) => {
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/api/ws', (ws) => {
    socket = ws;
  });
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: createFgaInterface() }));
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'mxu-config-FGAA',
      JSON.stringify({
        version: '1.0',
        instances: [{ id: 'capture-fixture', name: '截取测试', tasks: [] }],
        settings: { language: 'zh-CN' },
        lastActiveInstanceId: 'capture-fixture',
      }),
    );
  });
  await page.goto('/');
  await page.getByRole('button', { name: '跳过（DEV）', exact: true }).click();
  await page.evaluate(() => {
    const files = ['servant_0.png', 'ce_0.png'];
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string, args: { session: string; file: string; name: string }) => {
          if (command === 'fgaa_pending_support_captures')
            return [
              {
                session: '12345678-1234-1234-1234-123456789abc',
                count: files.length,
                completedAt: 1792972800000,
              },
            ];
          if (command === 'fgaa_support_storage_info')
            return {
              dataDirectory: '/test/data',
              configurationDirectory: '/test/config',
              servants: 1,
              ces: 0,
              friends: 0,
            };
          if (command === 'fgaa_list_support_image_files' || command === 'fgaa_list_recordings')
            return [];
          if (args.session !== '12345678-1234-1234-1234-123456789abc') throw Error('Wrong session');
          if (command === 'fgaa_list_captured_support_images') return [...files];
          if (command === 'fgaa_preview_captured_support_image')
            return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=';
          if (command === 'fgaa_save_captured_support_image') {
            if (args.name === 'Existing.png') throw Error('Exists');
            if (args.name !== 'Custom/portrait.png') throw Error('Wrong name');
            files.splice(files.indexOf(args.file), 1);
            return;
          }
          throw Error(command);
        },
      },
    });
  });
  await expect.poll(() => Boolean(socket)).toBe(true);
  const storedInstances = await page.evaluate(
    () => JSON.parse(localStorage.getItem('mxu-config-FGAA')!).instances as Array<{ id: string }>,
  );
  // 已有实例启动不得被默认预设新建重复 Tab 或抢占焦点
  expect(storedInstances).toHaveLength(1);
  const instanceId = storedInstances[0].id;
  const send = (event: string, sequence: number, payload: object) =>
    socket!.send(
      JSON.stringify({
        type: 'maa-agent-output',
        payload: {
          instance_id: instanceId,
          stream: 'stdout',
          line: JSON.stringify({
            protocol: 1,
            event,
            sequence,
            payload,
            runId: '87654321-1234-1234-1234-123456789abc',
            nativeTaskId: 5,
            time: '2026-10-26T00:00:00Z',
          }),
        },
      }),
    );
  send('started', 1, { taskId: 'capture-task', mode: 'SupportImageMaker' });
  send('finished', 2, {
    status: 'completed',
    reason: 'support_images_extracted',
    details: { supportImageSession: '12345678-1234-1234-1234-123456789abc' },
  });
  const dialog = page.getByRole('dialog', { name: '命名截取的助战图片' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('checkbox').first().check();
  // B-P1-4: Naming uses split Group (optional) + Name inputs with live resolved path preview
  const groupInput = dialog.getByLabel('分组（可选）', { exact: true });
  const nameInput = dialog.getByLabel('名称', { exact: true });
  await nameInput.fill('Existing');
  await dialog.getByRole('button', { name: '保存勾选的图片' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('checkbox')).toHaveCount(2);
  await groupInput.fill('Custom');
  await nameInput.fill('portrait');
  await expect(dialog.getByText('保存路径：Custom/portrait.png', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '保存勾选的图片' }).click();
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.evaluate(() => Object.defineProperty(window, 'isTauri', { value: true }));
  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  await page.getByRole('button', { name: /^存储/ }).click();
  await page.getByRole('button', { name: /第 1 批.*1 张图片/ }).click();
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
  await expect(dialog.getByRole('img', { name: 'ce_0.png' })).toBeVisible();
  await page.screenshot({ path: 'test-results/fgaa-capture-namer.png' });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: /第 1 批.*1 张图片/ }).click();
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
});
