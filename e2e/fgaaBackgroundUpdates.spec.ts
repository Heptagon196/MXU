import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';

const SCREENSHOT_DIR = process.env.FGAA_VERIFY_SCREENSHOT_DIR || 'test-results';

function shotPath(filename: string): string {
  return path.join(SCREENSHOT_DIR, filename);
}

async function checkNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    return document.documentElement.scrollWidth - document.documentElement.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(2);
}

async function dismissBootOverlayIfPresent(page: Page) {
  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
  }
}

test('Desktop Wave 2: Wiki-home always-visible trigger, non-Wiki zero-noise, 8-provider grouped modal, filters, policy drawer, restart notice, light & dark modes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
  });
  await page.goto('/');
  await dismissBootOverlayIfPresent(page);
  await page.waitForFunction(() => Boolean(window.__FGAA_BG_UPDATES__));

  // Set all 8 providers idle / up_to_date
  await page.evaluate(() => {
    window.__FGAA_BG_UPDATES__!.reset();
    window.__FGAA_BG_UPDATES__!.setTestState({
      items: {
        chaldea_data: { status: 'up_to_date', currentVersion: 'v20261222' },
        automation_component: { status: 'up_to_date', currentVersion: 'v6.2.0' },
        avatar_vision: { status: 'up_to_date', currentVersion: 'icon-embed-v2.0.0__20261224' },
        models_dev: { status: 'up_to_date', currentVersion: '2026-12-22' },
        ugc_collections: { status: 'up_to_date' },
        ugc_skills: { status: 'up_to_date' },
        wiki_localization: { status: 'up_to_date' },
        atlas_map_data: { status: 'up_to_date', currentVersion: '5/5 · e037e4' },
      },
    });
  });

  // 1. Non-Wiki Zero-Noise Rule: on automation & settings when all 7 providers are up-to-date, button is HIDDEN
  await page.locator('#fgaa-tab-automation').click();
  await expect(page.getByTestId('bg-update-topbar-btn')).toHaveCount(0);

  await page.locator('#fgaa-tab-settings').click();
  await expect(page.getByTestId('bg-update-topbar-btn')).toHaveCount(0);

  // 2. Wiki Home Always-Visible Button: on chaldea page, button IS VISIBLE in calm idle state
  await page.locator('#fgaa-tab-chaldea').click();
  const topbarBtn = page.getByTestId('bg-update-topbar-btn');
  await expect(topbarBtn).toBeVisible();
  await expect(topbarBtn).toHaveAttribute('data-state', 'idle');
  await expect(topbarBtn).toContainText('检查更新');
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: shotPath('bg-updates-v2-desktop-wiki-idle.png') });

  // Clicking opens the update center modal: H-P1-3 shows compact all-clear card & folds all 8 modules by default
  await topbarBtn.click();
  const modal = page.getByTestId('bg-update-center-modal');
  await expect(modal).toBeVisible();
  await expect(modal).toHaveAttribute('role', 'dialog');
  await expect(modal).toHaveAttribute('aria-modal', 'true');
  await expect(modal.getByTestId('bg-update-all-clear-card')).toBeVisible();
  await expect(modal.getByTestId('bg-update-all-clear-card')).toContainText('全部已是最新');

  const idleModulesToggle = modal.getByTestId('bg-update-all-modules-toggle');
  await expect(idleModulesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(idleModulesToggle).toContainText('查看全部数据模块');
  await expect(idleModulesToggle).toContainText('共 8 项');
  await expect(modal.getByTestId('bg-update-group-core')).toHaveCount(0);

  await idleModulesToggle.click();
  await expect(idleModulesToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(modal.getByTestId('bg-update-group-core')).toContainText('核心数据与组件');
  await expect(modal.getByTestId('bg-update-group-extension')).toContainText('扩展与社区资源');
  await idleModulesToggle.click();
  await expect(idleModulesToggle).toHaveAttribute('aria-expanded', 'false');

  await modal.getByRole('button', { name: '完成', exact: true }).click();
  await expect(modal).toBeHidden();

  // 3. Desktop Wi-Fi/PC auto-download with Chaldea + Maa progress bars, requiresRestart, and requires_review safety
  await page.locator('#fgaa-tab-automation').click();
  await page.evaluate(async () => {
    const w = window as unknown as {
      __FGAA_BG_TEST_APPLY_COUNTS__?: Record<string, number>;
      __FGAA_BG_RESOLVE_CHALDEA__?: () => void;
      __FGAA_BG_RESOLVE_AUTO__?: () => void;
    };
    w.__FGAA_BG_TEST_APPLY_COUNTS__ = { chaldea_data: 0, automation_component: 0, ugc_skills: 0 };

    window.__FGAA_BG_UPDATES__!.setMockProviders({
      chaldea_data: {
        check: async () => ({
          hasUpdate: true,
          currentVersion: 'v20261201',
          availableVersion: 'v20261222',
          estimatedBytes: 2_500_000,
          summary: '3 files',
        }),
        apply: async (onProgress) => {
          w.__FGAA_BG_TEST_APPLY_COUNTS__!.chaldea_data += 1;
          onProgress({ progress: 48, detail: '正在更新 servants.json…' });
          await new Promise<void>((resolve) => {
            w.__FGAA_BG_RESOLVE_CHALDEA__ = resolve;
          });
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: 'v20261222', summary: '2026-12-22T08:00:00Z' };
        },
      },
      automation_component: {
        check: async () => ({
          hasUpdate: true,
          currentVersion: 'v6.1.0-ocr-old',
          availableVersion: 'v6.2.0-ocr-new',
          estimatedBytes: 80_000_000,
        }),
        apply: async (onProgress) => {
          w.__FGAA_BG_TEST_APPLY_COUNTS__!.automation_component += 1;
          onProgress({ progress: 74, detail: 'MaaFramework-v6.2.0.zip' });
          await new Promise<void>((resolve) => {
            w.__FGAA_BG_RESOLVE_AUTO__ = resolve;
          });
          onProgress({ progress: 100 });
          return {
            updated: true,
            currentVersion: 'v6.2.0-ocr-new',
            requiresRestart: true,
          };
        },
      },
      models_dev: {
        check: async () => ({ hasUpdate: false, currentVersion: '2026-12-22' }),
      },
      avatar_vision: {
        check: async () => ({ hasUpdate: false, currentVersion: 'icon-embed-v2.0.0__20261224' }),
      },
      ugc_collections: {
        check: async () => ({ hasUpdate: false }),
      },
      ugc_skills: {
        check: async () => ({
          hasUpdate: true,
          requiresManualReview: true,
          itemCount: 1,
          reviewReason: 'skill_permission_reapproval',
        }),
        apply: async () => {
          w.__FGAA_BG_TEST_APPLY_COUNTS__!.ugc_skills += 1;
          return { updated: true };
        },
      },
      wiki_localization: {
        check: async () => ({ hasUpdate: false }),
      },
      atlas_map_data: {
        check: async () => ({ hasUpdate: false, currentVersion: '5/5 · e037e4' }),
      },
    });

    void window.__FGAA_BG_UPDATES__!.getState().checkAll({
      force: true,
      detectNetwork: async () => ({
        online: true,
        metered: false,
        transport: 'desktop',
        source: 'desktop',
      }),
    });
  });

  // Topbar button appears even on automation page with live average progress ((48 + 74) / 2 = 61%)
  await expect(topbarBtn).toBeVisible();
  await expect(topbarBtn).toHaveAttribute('data-state', 'downloading');
  await expect(topbarBtn).toContainText('61%');

  // Verify requires_review item NEVER auto-applied even on Desktop/Wi-Fi
  const midCounts = await page.evaluate(() => {
    const w = window as unknown as {
      __FGAA_BG_TEST_APPLY_COUNTS__?: Record<string, number>;
    };
    return {
      counts: w.__FGAA_BG_TEST_APPLY_COUNTS__,
      skillStatus: window.__FGAA_BG_UPDATES__!.getState().items.ugc_skills.status,
    };
  });
  expect(midCounts.counts).toEqual({ chaldea_data: 1, automation_component: 1, ugc_skills: 0 });
  expect(midCounts.skillStatus).toBe('requires_review');

  // Open update center modal in Light Mode
  await topbarBtn.click();
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('bg-update-network-badge')).toContainText('Wi-Fi / 桌面自动下载');
  await expect(modal.getByTestId('bg-update-metered-banner')).toHaveCount(0);

  // H-P1-3: Primary section surfaces ONLY actionable items (3), while full 8-module list is folded by default
  const actionableSection = modal.getByTestId('bg-update-actionable-section');
  await expect(actionableSection).toBeVisible();
  const activeModulesToggle = modal.getByTestId('bg-update-all-modules-toggle');
  await expect(activeModulesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(modal.getByTestId('bg-update-card-models_dev')).toHaveCount(0);

  // Verify Chaldea + Maa progress bars inside actionable section
  const chaldeaCard = actionableSection.getByTestId('bg-update-card-chaldea_data');
  const autoCard = actionableSection.getByTestId('bg-update-card-automation_component');
  await expect(chaldeaCard).toContainText('下载中 48%');
  await expect(actionableSection.getByTestId('bg-update-progress-chaldea_data')).toBeVisible();
  await expect(autoCard).toContainText('下载中 74%');
  await expect(
    actionableSection.getByTestId('bg-update-progress-automation_component'),
  ).toBeVisible();

  // Verify skill review card shows localized warning and NOT raw snake_case code
  const skillsCard = actionableSection.getByTestId('bg-update-card-ugc_skills');
  await expect(skillsCard).toContainText('需人工复核');
  await expect(skillsCard).not.toContainText('skill_permission_reapproval');
  await expect(actionableSection.getByTestId('bg-update-action-ugc_skills')).toContainText(
    '前往设置复核',
  );

  // Verify Collapsible Download Policy card (collapsed by default, toggles cleanly)
  const policyToggle = modal.getByTestId('bg-update-policy-toggle');
  await expect(policyToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(policyToggle).toContainText('Wi-Fi 自动 · 流量确认');
  await expect(modal.getByTestId('bg-update-policy-body')).toHaveCount(0);
  await policyToggle.click();
  await expect(policyToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(modal.getByTestId('bg-update-policy-body')).toBeVisible();
  await policyToggle.click();
  await expect(policyToggle).toHaveAttribute('aria-expanded', 'false');

  // Expand all 8 data modules disclosure and verify both grouped sections & all 8 providers
  await activeModulesToggle.click();
  await expect(activeModulesToggle).toHaveAttribute('aria-expanded', 'true');
  const allModulesPanel = modal.getByTestId('bg-update-all-modules-panel');
  await expect(allModulesPanel).toBeVisible();
  const coreGroup = allModulesPanel.getByTestId('bg-update-group-core');
  const extGroup = allModulesPanel.getByTestId('bg-update-group-extension');
  await expect(coreGroup).toContainText('核心数据与组件');
  await expect(extGroup).toContainText('扩展与社区资源');
  await expect(coreGroup.getByTestId('bg-update-card-chaldea_data')).toBeVisible();
  await expect(coreGroup.getByTestId('bg-update-card-atlas_map_data')).toBeVisible();
  await expect(coreGroup.getByTestId('bg-update-card-automation_component')).toBeVisible();
  await expect(coreGroup.getByTestId('bg-update-card-avatar_vision')).toBeVisible();
  await expect(extGroup.getByTestId('bg-update-card-models_dev')).toBeVisible();
  await expect(extGroup.getByTestId('bg-update-card-ugc_skills')).toBeVisible();

  await page.waitForTimeout(220);
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: shotPath('bg-updates-v2-desktop-light.png') });

  // Finish deferred Chaldea & Maa downloads -> Maa displays requiresRestart notice
  await page.evaluate(() => {
    const w = window as unknown as {
      __FGAA_BG_RESOLVE_CHALDEA__?: () => void;
      __FGAA_BG_RESOLVE_AUTO__?: () => void;
    };
    w.__FGAA_BG_RESOLVE_CHALDEA__?.();
    w.__FGAA_BG_RESOLVE_AUTO__?.();
  });

  await expect(allModulesPanel.getByTestId('bg-update-card-chaldea_data')).toContainText('已更新');
  await expect(autoCard).toContainText('已更新');
  await expect(
    actionableSection.getByTestId('bg-update-restart-automation_component'),
  ).toBeVisible();
  await expect(
    actionableSection.getByTestId('bg-update-restart-automation_component'),
  ).toContainText('更新完成，重启应用后生效');
  await expect(skillsCard).toContainText('需人工复核');

  // Close modal, switch to real Dark Theme via Settings -> 外观 -> 深色, re-open modal
  await modal.getByRole('button', { name: '完成', exact: true }).click();
  await expect(modal).toBeHidden();

  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  const settingsRoot = page.locator('#fgaa-page-settings');
  const settingsNav = settingsRoot.getByRole('navigation', { name: '设置', exact: true });
  await settingsNav.getByRole('button', { name: '外观', exact: true }).click();
  await settingsRoot.getByRole('button', { name: '深色', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);

  // Re-open Background Update Center modal in real Dark Theme (still visible due to ugc_skills review)
  await topbarBtn.click();
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('bg-update-restart-automation_component')).toBeVisible();
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: shotPath('bg-updates-v2-desktop-dark.png') });
  await modal.getByTestId('bg-update-policy-toggle').click();
  await expect(modal.getByTestId('bg-update-policy-body')).toBeVisible();

  // Verify AI Provider Preset Modal also exposes the check-update trigger cleanly
  await modal.getByRole('button', { name: '完成', exact: true }).click();
  await settingsNav.getByRole('button', { name: 'AI 助手', exact: true }).click();
  await page.getByTestId('ai-add-provider-btn').click();
  const presetModal = page.getByTestId('ai-provider-preset-modal');
  await expect(presetModal).toBeVisible();
  await expect(presetModal.getByTestId('ai-preset-check-update-btn')).toBeVisible();
});

test('Android Mobile Wave 2: Wiki-home always-visible inside single topbar, non-Wiki zero-noise, Cellular/Metered Chaldea+Maa+models.dev confirmation, portrait 390x844 & landscape 844x390', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');
  await dismissBootOverlayIfPresent(page);
  await page.waitForFunction(() => Boolean(window.__FGAA_BG_UPDATES__));

  // Set all 8 providers idle / up_to_date
  await page.evaluate(() => {
    window.__FGAA_BG_UPDATES__!.reset();
    window.__FGAA_BG_UPDATES__!.setTestState({
      items: {
        chaldea_data: { status: 'up_to_date', currentVersion: 'v20261222' },
        automation_component: { status: 'up_to_date', currentVersion: 'v6.2.0' },
        avatar_vision: { status: 'up_to_date', currentVersion: 'icon-embed-v2.0.0__20261224' },
        models_dev: { status: 'up_to_date', currentVersion: '2026-12-22' },
        ugc_collections: { status: 'up_to_date' },
        ugc_skills: { status: 'up_to_date' },
        wiki_localization: { status: 'up_to_date' },
        atlas_map_data: { status: 'up_to_date', currentVersion: '5/5 · e037e4' },
      },
    });
  });

  // 1. Android Single Topbar Iron Law + Wiki Home Always-Visible Button (idle 40x40 compact button)
  const mobileTopbar = page.locator('header.fgaa-mobile-topbar');
  await expect(mobileTopbar).toHaveCount(1);
  const topbarBtn = mobileTopbar.getByTestId('bg-update-topbar-btn');
  await expect(topbarBtn).toBeVisible();
  await expect(topbarBtn).toHaveAttribute('data-state', 'idle');
  await expect(topbarBtn).toHaveAttribute('aria-label', /.+/);
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: shotPath('bg-updates-v2-mobile-wiki-idle-390.png') });

  // 2. Non-Wiki Zero-Noise Rule on Android: switching to automation hides idle update button
  await page.locator('#fgaa-tab-automation').click();
  await expect(page.getByTestId('bg-update-topbar-btn')).toHaveCount(0);
  await page.locator('#fgaa-tab-chaldea').click();
  await expect(topbarBtn).toBeVisible();

  // 3. Cellular / Metered check: Chaldea + Maa + models.dev await confirmation, ugc_skills requires_review
  await page.evaluate(async () => {
    const w = window as unknown as {
      __FGAA_BG_MOBILE_APPLY__?: Record<string, number>;
    };
    w.__FGAA_BG_MOBILE_APPLY__ = {
      chaldea_data: 0,
      automation_component: 0,
      models_dev: 0,
      ugc_skills: 0,
    };

    window.__FGAA_BG_UPDATES__!.setMockProviders({
      chaldea_data: {
        check: async () => ({
          hasUpdate: true,
          currentVersion: 'v20261201',
          availableVersion: 'v20261222',
          estimatedBytes: 2_400_000,
          summary: '2 files',
        }),
        apply: async (onProgress) => {
          w.__FGAA_BG_MOBILE_APPLY__!.chaldea_data += 1;
          onProgress({ progress: 55, detail: 'servants.json' });
          await new Promise((r) => setTimeout(r, 60));
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: 'v20261222' };
        },
      },
      automation_component: {
        check: async () => ({
          hasUpdate: true,
          currentVersion: 'v6.1.0',
          availableVersion: 'v6.2.0',
          estimatedBytes: 78_000_000,
        }),
        apply: async (onProgress) => {
          w.__FGAA_BG_MOBILE_APPLY__!.automation_component += 1;
          onProgress({ progress: 65, detail: 'MaaFramework-v6.2.0.zip' });
          await new Promise((r) => setTimeout(r, 60));
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: 'v6.2.0', requiresRestart: true };
        },
      },
      models_dev: {
        check: async () => ({
          hasUpdate: true,
          currentVersion: '2026-12-01',
          availableVersion: '2026-12-22',
          estimatedBytes: 150_000,
        }),
        apply: async (onProgress) => {
          w.__FGAA_BG_MOBILE_APPLY__!.models_dev += 1;
          onProgress({ progress: 50 });
          await new Promise((r) => setTimeout(r, 60));
          onProgress({ progress: 100 });
          return { updated: true, currentVersion: '2026-12-22' };
        },
      },
      ugc_skills: {
        check: async () => ({
          hasUpdate: true,
          requiresManualReview: true,
          itemCount: 1,
          reviewReason: 'skill_permission_reapproval',
        }),
        apply: async () => {
          w.__FGAA_BG_MOBILE_APPLY__!.ugc_skills += 1;
          return { updated: true };
        },
      },
      ugc_collections: {
        check: async () => ({ hasUpdate: false }),
      },
      avatar_vision: {
        check: async () => ({ hasUpdate: false, currentVersion: 'icon-embed-v2.0.0__20261224' }),
      },
      wiki_localization: {
        check: async () => ({ hasUpdate: false }),
      },
      atlas_map_data: {
        check: async () => ({ hasUpdate: false, currentVersion: '5/5 · e037e4' }),
      },
    });

    await window.__FGAA_BG_UPDATES__!.getState().checkAll({
      force: true,
      detectNetwork: async () => ({
        online: true,
        metered: true,
        transport: 'cellular',
        source: 'android_native',
      }),
    });
  });

  // Strictly NO auto-downloads on metered cellular network
  const beforeConfirm = await page.evaluate(() => {
    const w = window as unknown as {
      __FGAA_BG_MOBILE_APPLY__?: Record<string, number>;
    };
    const st = window.__FGAA_BG_UPDATES__!.getState();
    return {
      counts: w.__FGAA_BG_MOBILE_APPLY__,
      chaldeaStatus: st.items.chaldea_data.status,
      autoStatus: st.items.automation_component.status,
      modelsStatus: st.items.models_dev.status,
      skillStatus: st.items.ugc_skills.status,
    };
  });
  expect(beforeConfirm.counts).toEqual({
    chaldea_data: 0,
    automation_component: 0,
    models_dev: 0,
    ugc_skills: 0,
  });
  expect(beforeConfirm.chaldeaStatus).toBe('awaiting_confirm');
  expect(beforeConfirm.autoStatus).toBe('awaiting_confirm');
  expect(beforeConfirm.modelsStatus).toBe('awaiting_confirm');
  expect(beforeConfirm.skillStatus).toBe('requires_review');

  // Topbar button shows combined pending + review count (4) inside single mobile topbar
  await expect(mobileTopbar).toHaveCount(1);
  await expect(topbarBtn).toBeVisible();
  await expect(topbarBtn).toContainText('4');
  await checkNoHorizontalOverflow(page);

  // Open modal in portrait 390x844
  await topbarBtn.click();
  const modal = page.getByTestId('bg-update-center-modal');
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('bg-update-network-badge')).toContainText('移动流量 · 需确认');

  // Metered warning banner shows combined size (~76.8 MB) & confirm-all CTA for 3 pending items
  const meteredBanner = modal.getByTestId('bg-update-metered-banner');
  await expect(meteredBanner).toBeVisible();
  await expect(meteredBanner).toContainText('移动流量');
  await expect(meteredBanner).toContainText('MB');
  const confirmAllBtn = modal.getByTestId('bg-update-confirm-metered-all-btn');
  await expect(confirmAllBtn).toBeVisible();
  await expect(confirmAllBtn).toContainText('确认使用流量下载全部 (3)');

  // Mobile icon-only check-all button must have accessible aria-label
  await expect(modal.getByTestId('bg-update-check-all-btn')).toHaveAttribute('aria-label', /.+/);

  // H-P1-3: Full 8-module groups start collapsed; expand to inspect both groups & localized review warning
  const mobileActionable = modal.getByTestId('bg-update-actionable-section');
  await expect(mobileActionable).toBeVisible();
  const mobileModulesToggle = modal.getByTestId('bg-update-all-modules-toggle');
  await expect(mobileModulesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(modal.getByTestId('bg-update-group-core')).toHaveCount(0);
  await mobileModulesToggle.click();
  const mobileModulesPanel = modal.getByTestId('bg-update-all-modules-panel');
  await expect(mobileModulesPanel.getByTestId('bg-update-group-core')).toContainText(
    '核心数据与组件',
  );
  await expect(mobileModulesPanel.getByTestId('bg-update-group-extension')).toContainText(
    '扩展与社区资源',
  );
  const skillsCard = mobileActionable.getByTestId('bg-update-card-ugc_skills');
  await expect(skillsCard).toContainText('需人工复核');
  await expect(skillsCard).not.toContainText('skill_permission_reapproval');

  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: shotPath('bg-updates-v2-mobile-metered-390.png') });

  // Landscape mobile check (844x390)
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await expect(modal).toBeVisible();
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: shotPath('bg-updates-v2-mobile-metered-844x390.png') });

  // Return to portrait 390x844 and confirm all 3 cellular updates
  await page.setViewportSize({ width: 390, height: 844 });
  await confirmAllBtn.click();

  await expect(mobileModulesPanel.getByTestId('bg-update-card-chaldea_data')).toContainText(
    '已更新',
  );
  await expect(mobileActionable.getByTestId('bg-update-card-automation_component')).toContainText(
    '已更新',
  );
  await expect(
    mobileActionable.getByTestId('bg-update-restart-automation_component'),
  ).toBeVisible();
  await expect(mobileModulesPanel.getByTestId('bg-update-card-models_dev')).toContainText('已更新');
  await expect(meteredBanner).toHaveCount(0);
  await expect(skillsCard).toContainText('需人工复核');

  const afterConfirm = await page.evaluate(() => {
    const w = window as unknown as {
      __FGAA_BG_MOBILE_APPLY__?: Record<string, number>;
    };
    return w.__FGAA_BG_MOBILE_APPLY__;
  });
  expect(afterConfirm).toEqual({
    chaldea_data: 1,
    automation_component: 1,
    models_dev: 1,
    ugc_skills: 0,
  });
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: shotPath('bg-updates-v2-mobile-confirmed-390.png') });
});
