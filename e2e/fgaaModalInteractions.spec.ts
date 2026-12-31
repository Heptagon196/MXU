import { test, expect, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import { defaultConfig } from '../src/types/config';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+p4eYAAAAASUVORK5CYII=',
  'base64',
);

async function setupBaseAppRoutes(
  page: Page,
  options?: {
    android?: boolean;
    wallpaper?: boolean;
  },
) {
  await page.route('**/api/interface', (route) =>
    route.fulfill({
      json: {
        interface: createFgaInterface(),
        translations: {},
        basePath: '',
        dataPath: '/fixture',
      },
    }),
  );

  if (options?.wallpaper) {
    const configWithWallpaper = {
      ...defaultConfig,
      settings: {
        ...defaultConfig.settings,
        language: 'zh-CN' as const,
        onboardingCompleted: true,
        backgroundImage: 'wallpaper.png',
        backgroundOpacity: 40,
      },
    };
    await page.route('**/api/config/snapshot', (route) =>
      route.fulfill({
        json: {
          config: configWithWallpaper,
          revision: 'rev-wallpaper-1',
        },
      }),
    );
    await page.route('**/api/config', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: configWithWallpaper });
      }
      return route.fulfill({ status: 200, json: { ok: true, revision: 'rev-wallpaper-2' } });
    });
    await page.route('**/api/background-image', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: ONE_PIXEL_PNG,
      }),
    );
  } else {
    await page.route('**/api/config', (route) => route.fulfill({ status: 404 }));
  }

  await page.addInitScript((isAndroid: boolean) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.removeItem('fgaa.battle-library.v1');
    localStorage.removeItem('fgaa.battle-collections.v1');
    if (isAndroid) {
      Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
    }
  }, Boolean(options?.android));
}

async function dismissChaldeaStartupIfPresent(page: Page) {
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
  }
}

test('P0 #1 & P2 #29: ConfirmDialog respects focused Cancel / Secondary Confirm on Enter and wraps 3-button footer cleanly', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await setupBaseAppRoutes(page);
  await page.goto('/');
  await dismissChaldeaStartupIfPresent(page);

  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByLabel('导入 .fga', { exact: true }).setInputFiles({
    name: 'exclusive.fga',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({ autoskill_name: '独占周回配置', autoskill_cmd: 'a1,4' }),
    ),
  });
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '独占周回配置',
  );

  // 1) Standard 2-button delete ConfirmDialog (via converged detail More menu): Enter while Cancel is focused MUST NOT delete!
  await page.getByTestId('battle-library-detail-more-btn').click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();
  const deleteEntryDialog = page.getByRole('dialog', { name: '删除配置', exact: true });
  await expect(deleteEntryDialog).toBeVisible();
  const entryCancelBtn = deleteEntryDialog.getByRole('button', { name: '取消', exact: true });
  await expect(entryCancelBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(deleteEntryDialog).toHaveCount(0);
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '独占周回配置',
  );

  // 2) Create a collection containing the exclusive config to test 3-button ConfirmDialog
  await page.getByTestId('battle-library-list-more-btn').click();
  await page.getByRole('menuitem', { name: '批量选择', exact: true }).click();
  await page.getByRole('button', { name: '全选配置', exact: true }).click();
  await page.getByRole('button', { name: '用所选新建合集（1）', exact: true }).click();
  const createColDialog = page.getByRole('dialog', { name: '新建合集', exact: true });
  await expect(createColDialog).toBeVisible();
  await createColDialog.locator('input[type="text"]').fill('活动周回合集');
  await createColDialog.getByRole('button', { name: '确认', exact: true }).click();
  await expect(createColDialog).toHaveCount(0);

  // Open 3-button Delete Collection ConfirmDialog (via converged collection More menu) on narrow mobile viewport to also check footer wrap
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('battle-library-collection-more-btn').click();
  await page.getByRole('menuitem', { name: '删除合集', exact: true }).click();
  const deleteColDialog = page.getByRole('dialog', { name: '删除合集', exact: true });
  await expect(deleteColDialog).toBeVisible();

  // Verify no horizontal overflow in narrow 3-button footer
  const overflowInfo = await deleteColDialog.evaluate((el) => ({
    panelOverflow: el.scrollWidth - el.clientWidth,
    docOverflow: document.documentElement.scrollWidth - window.innerWidth,
  }));
  expect(overflowInfo.panelOverflow).toBeLessThanOrEqual(0);
  expect(overflowInfo.docOverflow).toBeLessThanOrEqual(0);

  // Focus starts on Cancel -> pressing Enter MUST cancel (preserve BOTH collection & exclusive entry)
  const colCancelBtn = deleteColDialog.getByRole('button', { name: '取消', exact: true });
  await expect(colCancelBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(deleteColDialog).toHaveCount(0);
  await expect(page.getByTestId('battle-library-collection-banner')).toBeVisible();

  // Re-open -> Tab to Secondary Confirm ("仅解散合集") -> Enter MUST dissolve ONLY (preserve exclusive entry!)
  await page.getByTestId('battle-library-collection-more-btn').click();
  await page.getByRole('menuitem', { name: '删除合集', exact: true }).click();
  await expect(deleteColDialog).toBeVisible();
  await expect(colCancelBtn).toBeFocused();
  await page.keyboard.press('Tab');
  const dissolveOnlyBtn = deleteColDialog.getByRole('button', {
    name: '仅解散合集（保留配队库中的配队）',
    exact: true,
  });
  await expect(dissolveOnlyBtn).toBeFocused();
  await page.keyboard.press('Enter');

  // Dialog closed, collection dissolved, AND exclusive battle config preserved!
  await expect(deleteColDialog).toHaveCount(0);
  await expect(page.getByTestId('battle-library-collection-banner')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '配置名称', exact: true })).toContainText(
    '独占周回配置',
  );
});

test('P1 #16: Escape inside OptionSelectDropdown closes dropdown ONLY and preserves parent modal', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await setupBaseAppRoutes(page);
  // Seed a second enabled UGC source so the community source OptionSelectDropdown is displayed
  await page.addInitScript(() => {
    localStorage.setItem(
      'fgaa.ugc.settings.v1',
      JSON.stringify({
        schemaVersion: 1,
        useToken: true,
        proxyOverride: null,
        effectiveProxy: null,
        sources: [
          {
            id: 'official',
            displayName: 'FGAA 官方社区源',
            url: 'https://github.com/Heptagon196/FGAA',
            owner: 'Heptagon196',
            repo: 'FGAA',
            partyCategory: '配队',
            skillCategory: 'AI 技能',
            localizationCategory: '图鉴汉化',
            navigationCategory: '导航适配',
            enabled: true,
            readonly: true,
          },
          {
            id: 'custom-mirror',
            displayName: '自定义社区源',
            url: 'https://github.com/example/fgaa-community',
            owner: 'example',
            repo: 'fgaa-community',
            partyCategory: '配队',
            skillCategory: 'AI 技能',
            localizationCategory: '图鉴汉化',
            navigationCategory: '导航适配',
            enabled: true,
            readonly: false,
          },
        ],
      }),
    );
  });
  await page.goto('/');
  await dismissChaldeaStartupIfPresent(page);

  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByTestId('battle-library-acquire-btn').click();
  await page.getByRole('menuitem', { name: '社区广场', exact: true }).click();

  const plazaDialog = page.getByRole('dialog', { name: /社区广场/ });
  await expect(plazaDialog).toBeVisible();

  const sourceDropdownTrigger = plazaDialog.getByRole('button', { name: '社区源', exact: true });
  await expect(sourceDropdownTrigger).toBeVisible();
  await sourceDropdownTrigger.click();

  const listbox = page.getByRole('listbox');
  await expect(listbox).toBeVisible();

  // First Escape closes ONLY the dropdown and returns focus to trigger; parent modal stays open!
  await page.keyboard.press('Escape');
  await expect(listbox).toHaveCount(0);
  await expect(plazaDialog).toBeVisible();
  await expect(sourceDropdownTrigger).toBeFocused();

  // Second Escape closes the parent modal cleanly!
  await page.keyboard.press('Escape');
  await expect(plazaDialog).toHaveCount(0);
});

test('P2 #29: Screenshot modal Escape closes ContextMenu first, then modal on second Escape', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupBaseAppRoutes(page, { android: true });
  await page.goto('/');
  await dismissChaldeaStartupIfPresent(page);

  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await page.locator('#fgaa-mobile-screenshot-button').click();

  const screenshotModal = page.locator('#fgaa-mobile-screenshot-modal');
  await expect(screenshotModal).toBeVisible();

  // Open ContextMenu inside screenshot modal via right-click
  await screenshotModal.click({ button: 'right', position: { x: 180, y: 200 } });
  const saveMenuItem = page.getByRole('button', { name: '保存截图', exact: true });
  await expect(saveMenuItem).toBeVisible();

  // First Escape closes ONLY the context menu, keeping screenshot modal open
  await page.keyboard.press('Escape');
  await expect(saveMenuItem).toHaveCount(0);
  await expect(screenshotModal).toBeVisible();

  // Second Escape closes the screenshot modal itself
  await page.keyboard.press('Escape');
  await expect(screenshotModal).toHaveCount(0);
});

test('P1 #17 & P2 #29: Blocking FocusDialog ignores Escape/backdrop and stacks visibly above fullscreen editor', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await setupBaseAppRoutes(page);

  let releasePendingFocus!: () => void;
  const pendingFocusGate = new Promise<void>((resolve) => {
    releasePendingFocus = resolve;
  });
  let ackCount = 0;

  await page.route('**/api/focus/pending', async (route) => {
    await pendingFocusGate;
    await route.fulfill({
      json: [
        {
          request_id: 'blocking-req-1',
          instance_id: 'default',
          message: 'automation_confirm',
          details: {
            focus: {
              automation_confirm: '需要人工确认后继续执行自动化任务',
            },
          },
        },
      ],
    });
  });

  await page.route('**/api/focus/*/ack', async (route) => {
    ackCount += 1;
    await route.fulfill({ status: 200, json: { ok: true } });
  });

  await page.goto('/');
  await dismissChaldeaStartupIfPresent(page);

  // Open fullscreen FGO Battle Stage Editor (z-[1300]) FIRST
  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByRole('button', { name: '编辑技能顺序', exact: true }).click();

  const editor = page.getByRole('dialog', { name: '技能顺序', exact: true });
  await expect(editor).toBeVisible();

  // Now deliver the blocking FocusDialog while the fullscreen editor is open
  releasePendingFocus();

  const focusDialog = page.getByTestId('focus-dialog');
  await expect(focusDialog).toBeVisible();
  await expect(focusDialog).toHaveAttribute('role', 'alertdialog');
  await expect(focusDialog).toContainText('需要人工确认后继续执行自动化任务');

  // Verify visual stacking: FocusDialog backdrop z-index (1450) > editor z-index (1300)
  const stacking = await page.evaluate(() => {
    const focusPanel = document.querySelector<HTMLElement>('[data-testid="focus-dialog"]');
    const focusBackdrop = focusPanel?.parentElement;
    const editorEl = document.querySelector<HTMLElement>('.fgo-stage');
    const confirmBtn = focusPanel?.querySelector<HTMLButtonElement>('button');
    const rect = confirmBtn?.getBoundingClientRect();
    const hitEl = rect
      ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      : null;
    return {
      focusZ: focusBackdrop ? Number(getComputedStyle(focusBackdrop).zIndex) : 0,
      editorZ: editorEl ? Number(getComputedStyle(editorEl).zIndex) : 0,
      confirmButtonHit: Boolean(confirmBtn && hitEl && (hitEl === confirmBtn || confirmBtn.contains(hitEl))),
    };
  });
  expect(stacking.focusZ).toBe(1450);
  expect(stacking.focusZ).toBeGreaterThan(stacking.editorZ);
  expect(stacking.confirmButtonHit).toBe(true);

  // Pressing Escape MUST NOT dismiss or acknowledge blocking FocusDialog, nor close underlying editor!
  await page.keyboard.press('Escape');
  await expect(focusDialog).toBeVisible();
  await expect(editor).toBeVisible();
  expect(ackCount).toBe(0);

  // Clicking backdrop outside FocusDialog panel MUST NOT dismiss it either!
  await page.mouse.click(12, 12);
  await expect(focusDialog).toBeVisible();
  expect(ackCount).toBe(0);

  // Explicit Confirm button click acknowledges and closes FocusDialog cleanly; editor stays open!
  await focusDialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(focusDialog).toHaveCount(0);
  expect(ackCount).toBe(1);
  await expect(editor).toBeVisible();
});

test('P2 #27: Wallpaper .has-background-image syncs onto document.documentElement and styles Portaled modals', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await setupBaseAppRoutes(page, { wallpaper: true });
  await page.goto('/');
  await dismissChaldeaStartupIfPresent(page);

  await expect
    .poll(async () =>
      page.evaluate(() => document.documentElement.classList.contains('has-background-image')),
    )
    .toBe(true);

  await page.getByRole('tab', { name: '战斗配置', exact: true }).click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByTestId('battle-library-detail-more-btn').click();
  await page.getByRole('menuitem', { name: '删除配置', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: '删除配置', exact: true });
  await expect(dialog).toBeVisible();

  const computed = await dialog.evaluate((panel) => {
    const root = document.getElementById('root');
    const style = getComputedStyle(panel);
    return {
      isOutsideAppRoot: Boolean(root && !root.contains(panel) && document.body.contains(panel)),
      hasOverlayClass: panel.classList.contains('mxu-overlay-surface'),
      backdropFilter: style.backdropFilter,
      backgroundColor: style.backgroundColor,
    };
  });

  expect(computed.isOutsideAppRoot).toBe(true);
  expect(computed.hasOverlayClass).toBe(true);
  expect(computed.backdropFilter).toContain('blur(12px)');
  // Translucent wallpaper surface (alpha < 1, e.g. rgba(..., 0.5) or color(srgb ... / 0.5))
  expect(computed.backgroundColor).toMatch(/rgba\([^)]*,\s*0\.\d+\)|\/\s*0\.\d+\)/);
});

test('P2 #28: Mobile bottom sheet supports swipe-down-to-dismiss, snap-back, and ignores right-click / drag-out backdrop clicks', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupBaseAppRoutes(page, { android: true });
  await page.goto('/');
  await dismissChaldeaStartupIfPresent(page);

  await page.getByRole('tab', { name: '任务', exact: true }).click();
  await page.locator('#fgaa-mobile-screenshot-button').click();

  const modal = page.locator('#fgaa-mobile-screenshot-modal');
  await expect(modal).toBeVisible();
  const handle = modal.locator('[data-modal-mobile-handle="true"]');
  await expect(handle).toBeVisible();

  // 1) Right-click on backdrop corner MUST NOT close modal
  await page.mouse.click(12, 12, { button: 'right' });
  await expect(modal).toBeVisible();

  // 2) Pointer drag starting inside panel and ending on backdrop MUST NOT close modal
  const panelBox = (await modal.boundingBox())!;
  await page.mouse.move(panelBox.x + panelBox.width / 2, panelBox.y + panelBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(12, 12, { steps: 5 });
  await page.mouse.up();
  await expect(modal).toBeVisible();

  // 3) Small slow drag down (< 80px) translates panel smoothly and snaps back WITHOUT closing
  const handleBox = (await handle.boundingBox())!;
  const hx = handleBox.x + handleBox.width / 2;
  const hy = handleBox.y + handleBox.height / 2;
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.mouse.move(hx, hy + 40, { steps: 10 });
  await expect(modal).toHaveAttribute('data-sheet-dragging', 'true');
  const midTransform = await modal.evaluate((el) => getComputedStyle(el).transform);
  expect(midTransform).not.toBe('none');
  await page.waitForTimeout(180);
  await page.mouse.up();
  await expect(modal).toBeVisible();
  await expect(modal).not.toHaveAttribute('data-sheet-dragging', 'true');
  // Wait for snap-back transition to finish and clear inline transform cleanly
  await expect
    .poll(async () => modal.evaluate((el) => getComputedStyle(el).transform))
    .toBe('none');

  // 4) Full downward swipe (>= 80px) dismisses the sheet!
  const settledHandleBox = (await handle.boundingBox())!;
  const shx = settledHandleBox.x + settledHandleBox.width / 2;
  const shy = settledHandleBox.y + settledHandleBox.height / 2;
  await page.mouse.move(shx, shy);
  await page.mouse.down();
  await page.mouse.move(shx, shy + 125, { steps: 8 });
  await page.mouse.up();
  await expect(modal).toHaveCount(0);

  // 5) Re-open and verify fast downward flick (>= 32px, fast) also dismisses!
  await page.locator('#fgaa-mobile-screenshot-button').click();
  await expect(modal).toBeVisible();
  const handleBox2 = (await handle.boundingBox())!;
  const hx2 = handleBox2.x + handleBox2.width / 2;
  const hy2 = handleBox2.y + handleBox2.height / 2;
  await page.mouse.move(hx2, hy2);
  await page.mouse.down();
  await page.mouse.move(hx2, hy2 + 48, { steps: 2 });
  await page.mouse.up();
  await expect(modal).toHaveCount(0);
});
