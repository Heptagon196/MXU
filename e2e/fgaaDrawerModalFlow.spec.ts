import { test, expect, type Page } from '@playwright/test';

async function initAndroidMobile(
  page: Page,
  extraStorage?: Record<string, string>,
) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript((storage) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    if (storage) {
      for (const [k, v] of Object.entries(storage)) {
        localStorage.setItem(k, v);
      }
    }
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  }, extraStorage ?? null);
  await page.goto('/');
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
  }
}

test('Android drawer batch-delete opens unobstructed ConfirmDialog, focuses Cancel, and Enter on Cancel does NOT delete', async ({
  page,
}) => {
  const initialLibrary = {
    version: 1,
    entries: [
      { id: 'b-1', data: { autoskill_name: '批次甲', autoskill_cmd: 'a1' } },
      { id: 'b-2', data: { autoskill_name: '保留乙', autoskill_cmd: 'b2' } },
      { id: 'b-3', data: { autoskill_name: '批次丙', autoskill_cmd: 'c3' } },
    ],
  };

  await initAndroidMobile(page, {
    'fgaa.battle-library.v1': JSON.stringify(initialLibrary),
  });

  // Switch to Battle tab and open unified NavigationDrawer
  await page.getByRole('tab', { name: '战斗', exact: true }).click();
  await page.locator('#fgaa-mobile-menu-button').click();

  const drawer = page.getByRole('dialog', { name: '导航菜单', exact: true });
  await expect(drawer).toBeVisible();
  // Verify NavigationDrawer no longer uses native <dialog> Top Layer
  expect(await drawer.evaluate((el) => el.tagName)).not.toBe('DIALOG');
  await expect(drawer).toHaveAttribute('data-modal-z-index', '40');

  // Multi-select two entries via converged list More (...) menu and click Batch Delete inside the drawer
  await drawer.getByTestId('battle-library-list-more-btn').click();
  await drawer.getByRole('menuitem', { name: '批量选择', exact: true }).click();
  await drawer.getByRole('checkbox', { name: '选择配置：批次甲', exact: true }).check();
  await drawer.getByRole('checkbox', { name: '选择配置：批次丙', exact: true }).check();
  await drawer.getByRole('button', { name: '删除所选（2）', exact: true }).click();

  // Drawer closes cleanly so the ConfirmDialog is completely unobstructed
  await expect(drawer).toHaveCount(0);

  const confirmDialog = page.getByRole('dialog', { name: '删除配置', exact: true });
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText('批次甲、批次丙');

  // Confirm Cancel & Delete buttons are inside viewport and genuinely hit-testable (not inert / obscured)
  const cancelBtn = confirmDialog.getByRole('button', { name: '取消', exact: true });
  const deleteBtn = confirmDialog.getByRole('button', { name: '确认删除', exact: true });

  for (const btn of [cancelBtn, deleteBtn]) {
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    const hitMatches = await btn.evaluate((el, pt) => {
      const topEl = document.elementFromPoint(pt.x, pt.y);
      return Boolean(topEl && (topEl === el || el.contains(topEl)));
    }, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
    expect(hitMatches).toBe(true);
  }

  // Initial focus lands on Cancel, and pressing Enter cancels WITHOUT deleting any configs
  await expect(cancelBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirmDialog).toHaveCount(0);

  // Reopen drawer and verify all 3 entries still exist untouched
  await page.locator('#fgaa-mobile-menu-button').click();
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('checkbox', { name: '选择配置：批次甲', exact: true })).toBeVisible();
  await expect(drawer.getByRole('checkbox', { name: '选择配置：保留乙', exact: true })).toBeVisible();
  await expect(drawer.getByRole('checkbox', { name: '选择配置：批次丙', exact: true })).toBeVisible();

  // Clicking New Collection from the drawer closes drawer and opens compact ConfigSubpage sheet
  await drawer.getByRole('button', { name: /新建合集|从所选/ }).click();
  await expect(drawer).toHaveCount(0);

  const createSheet = page.getByRole('dialog', { name: '新建合集', exact: true });
  await expect(createSheet).toBeVisible();
  await expect(createSheet).toHaveAttribute('data-compact', 'true');

  // Swipe down slightly (< 80px) on compact sheet handle -> snaps back without closing
  const handle = createSheet.locator('.fga-config-dialog-handle');
  await expect(handle).toBeVisible();
  const handleBox = (await handle.boundingBox())!;
  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;

  await handle.dispatchEvent('pointerdown', {
    pointerId: 1,
    pointerType: 'touch',
    isPrimary: true,
    button: 0,
    clientX: startX,
    clientY: startY,
  });
  await page.evaluate(
    ({ x, y }) => {
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
    },
    { x: startX, y: startY + 24 },
  );
  await expect(createSheet).toBeVisible();

  // Swipe down >= 80px on compact sheet handle -> dismisses ConfigSubpage cleanly
  await handle.dispatchEvent('pointerdown', {
    pointerId: 2,
    pointerType: 'touch',
    isPrimary: true,
    button: 0,
    clientX: startX,
    clientY: startY,
  });
  await page.evaluate(
    ({ x, y }) => {
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 2,
          pointerType: 'touch',
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          pointerId: 2,
          pointerType: 'touch',
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
    },
    { x: startX, y: startY + 130 },
  );
  await expect(createSheet).toHaveCount(0);
});

test('right-clicking inside a nested ConfirmDialog does NOT close parent ConfigSubpage on mobile', async ({
  page,
}) => {
  await page.route('**/api/chaldea/status', (route) =>
    route.fulfill({
      json: {
        phase: 'ready',
        ready: true,
        hasCache: true,
        dataVersion: 20261226,
        updatedUtc: '2026-12-26T00:00:00Z',
        progress: 100,
        completedFiles: 1,
        totalFiles: 1,
        currentFile: '',
        detail: 'ready',
        error: null,
        mirrorCn: true,
        atlasMirrorCn: true,
        servantCount: 1,
        ceCount: 0,
        itemCount: 0,
        mcCount: 0,
        ccCount: 0,
        cacheSizeBytes: 4096,
      },
    }),
  );
  const minimalIndex = {
    dataVersion: 20261226,
    updatedUtc: '2026-12-26T00:00:00Z',
    atlasMirrorCn: true,
    servants: [
      {
        id: 105600,
        collectionNo: 382,
        nameCn: '美杜莎(Saber)',
        nameTw: '美杜莎(Saber)',
        nameJp: 'メドゥーサ(セイバー)',
        nameEn: 'Medusa (Saber)',
        nameKr: '메두사(세이버)',
        aliases: [],
        classId: 1,
        className: 'saber',
        classIcon: null,
        rarity: 5,
        cost: 16,
        cards: [1, 1, 2, 3, 3],
        npCard: 3,
        npCategory: 'st',
        atkMax: 12183,
        hpMax: 14450,
        obtain: '限定',
        gender: 'female',
        attribute: 'earth',
        icon: null,
      },
    ],
    craftEssences: [],
    items: [],
    mysticCodes: [],
    commandCodes: [],
    traitCatalog: [],
    enemies: [],
  };
  await page.route('**/api/chaldea/index', (route) => route.fulfill({ json: minimalIndex }));
  await page.route('**/api/chaldea/index/*', (route) => route.fulfill({ json: minimalIndex }));

  const locConfig = {
    version: 1,
    globalAutoUpdate: {
      enabled: false,
      checkOnStartup: false,
      checkAfterChaldeaSync: false,
      minIntervalHours: 6,
      androidWifiOnly: true,
    },
    displayPreference: {
      defaultTextPriority: 'community_first',
      defaultVoiceJpPriority: 'community_proofread_first',
      servantOverrides: {},
    },
    subscriptions: [
      {
        id: 'sub-test-1',
        name: '测试汉化仓库',
        description: '验证嵌套 ConfirmDialog 右键不会穿透关闭 ConfigSubpage',
        enabled: true,
        priority: 1,
        repoRef: {
          owner: 'fgaa-test',
          repo: 'wiki-loc',
          branch: 'main',
          canonicalUrl: 'https://github.com/fgaa-test/wiki-loc',
        },
        enabledModules: ['profiles'],
        syncScope: 'all_servants',
        autoUpdatePolicy: 'manual_only',
        tracking: {
          lastSyncedAt: '2026-01-01T00:00:00Z',
          lastCommitSha: 'abc123',
          lastError: null,
        },
        stats: {
          servantCount: 12,
          lastBatchAdded: 0,
          lastBatchUpdated: 0,
          lastBatchRemoved: 0,
        },
      },
    ],
    singlePacks: [],
  };

  await initAndroidMobile(page, {
    'fgaa.wiki.loc.config.v1': JSON.stringify(locConfig),
  });

  // Open WikiLocalizationDrawer (ConfigSubpage at z-[150]) from Chaldea Wiki toolbar
  await page.getByTestId('wiki-open-localization-drawer-btn').click();
  const drawerContent = page.getByTestId('wiki-localization-drawer');
  await expect(drawerContent).toBeVisible();

  const parentSubpage = page.locator('.fga-config-subpage').first();
  await expect(parentSubpage).toBeVisible();

  // Trigger nested ConfirmDialog inside ConfigSubpage
  const subCard = page.getByTestId('wiki-loc-sub-card-sub-test-1');
  await expect(subCard).toBeVisible();
  await subCard.getByRole('button', { name: '卸载', exact: true }).click();

  const nestedConfirm = page.getByRole('dialog', { name: '卸载订阅汉化仓库', exact: true });
  await expect(nestedConfirm).toBeVisible();

  // Right-click inside the nested ConfirmDialog (title & body) -> MUST NOT bubble to close parent ConfigSubpage!
  await nestedConfirm.locator('h2').click({ button: 'right' });
  await expect(nestedConfirm).toBeVisible();
  await expect(parentSubpage).toBeVisible();
  await expect(drawerContent).toBeVisible();

  // Pressing Escape closes ONLY the nested ConfirmDialog; parent ConfigSubpage stays open
  await page.keyboard.press('Escape');
  await expect(nestedConfirm).toHaveCount(0);
  await expect(parentSubpage).toBeVisible();
  await expect(drawerContent).toBeVisible();

  // Right-clicking directly on the parent ConfigSubpage when it IS topmost closes it cleanly
  await parentSubpage.locator('header h1').click({ button: 'right' });
  await expect(parentSubpage).toHaveCount(0);
});
