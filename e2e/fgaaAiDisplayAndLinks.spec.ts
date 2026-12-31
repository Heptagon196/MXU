import { test, expect } from '@playwright/test';

async function checkNoHorizontalOverflow(page: import('@playwright/test').Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(2);
}

const SAMPLE_ASSISTANT_MARKDOWN = [
  '**结论先说**：1/23 ~ 2/13 花神节自然回体即可，4/25 ~ 5/16 安条克击退战 [Mooncell](https://fgo.wiki/index.php?search=%E5%89%BD%E7%81%AD%E5%8D%81%E5%AD%97%E5%89%8D%E7%BA%BF&go=Go) 建议留 ~15 到 ~25 个金苹果，~~旧版碎石建议~~ 已废弃。',
  '',
  '重点相关：从者 [美杜莎(Saber)](fgaa://servant/105600)、礼装 [黑之圣杯](fgaa://ce/48)，单独素材 [龙之牙](fgaa://item/6512)。',
  '',
  '无限池与柱子战重点素材：[凶骨](fgaa://item/6516)、[世界树之种](fgaa://item/6502)、[蛮神心脏](fgaa://item/6517)、[混沌之爪](fgaa://item/6507)。',
  '',
  '快捷入口：[前往战斗配置库](fgaa://page/battle) · [打开 AI 设置](fgaa://page/settings/ai) · [打开 Chaldea 素材图鉴](fgaa://page/chaldea/items)',
].join('\n');

function buildSeedSessionsPayload(assistantText: string): string {
  const now = new Date().toISOString();
  return JSON.stringify({
    version: 1,
    sessions: [
      {
        sessionId: 'sess_display_audit_1',
        profileId: 'default',
        region: 'CN',
        title: 'AI 显示优化验证',
        createdAt: now,
        updatedAt: now,
        pinned: false,
        archived: false,
        draftText: '',
        draftAttachments: [],
        childrenByParent: {
          __root__: ['msg_u1'],
          msg_u1: ['msg_a1'],
        },
        activeChildByParent: {
          __root__: 'msg_u1',
          msg_u1: 'msg_a1',
        },
        nodes: {
          msg_u1: {
            id: 'msg_u1',
            parentId: null,
            role: 'user',
            content: '看看未来几个月有什么值得提前留体力的活动',
            status: 'completed',
            createdAt: now,
          },
          msg_a1: {
            id: 'msg_a1',
            parentId: 'msg_u1',
            role: 'assistant',
            content: assistantText,
            status: 'completed',
            createdAt: now,
          },
        },
      },
    ],
  });
}

test('Desktop AI markdown strikethrough fix, rich entity chips, and in-app page deep links', async ({
  page,
}) => {
  const payload = buildSeedSessionsPayload(SAMPLE_ASSISTANT_MARKDOWN);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript((seed) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem('fgaa_ai_store_v1:default:CN:sessions', seed);
  }, payload);
  await page.goto('/');

  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await expect(page.locator('#fgaa-page-assistant')).toBeVisible();
  await page.getByRole('button', { name: 'AI 显示优化验证' }).first().click();

  const md = page.locator('.fgaa-ai-markdown').first();
  await expect(md).toBeVisible();
  await expect(md).toContainText('1/23 ~ 2/13');
  await expect(md).toContainText('4/25 ~ 5/16');

  // Single-tilde date ranges must NEVER produce <del>; only explicit ~~旧版碎石建议~~ should
  const delTexts = await md.locator('del').allTextContents();
  expect(delTexts).toEqual(['旧版碎石建议']);

  // Entity chips and page links render as interactive buttons
  await expect(md.getByRole('button', { name: /美杜莎\(Saber\)/ })).toBeVisible();
  await expect(md.getByRole('button', { name: /黑之圣杯/ })).toBeVisible();
  await expect(md.getByRole('button', { name: /龙之牙/ })).toBeVisible();

  // Mooncell link opens In-App Web Viewer modal with top-right external browser button
  const mcBtn = md.getByTestId('ai-mooncell-link-chip').first();
  await expect(mcBtn).toBeVisible();
  await mcBtn.click();
  const webModal = page.getByTestId('in-app-web-viewer-modal');
  await expect(webModal).toBeVisible();
  await expect(webModal.getByTestId('in-app-web-viewer-external-btn')).toBeVisible();
  await expect(webModal.getByTestId('in-app-web-viewer-iframe')).toHaveAttribute(
    'src',
    /https:\/\/fgo\.wiki\//,
  );
  await checkNoHorizontalOverflow(page);
  await page.keyboard.press('Escape');
  await expect(webModal).toBeHidden();

  // Multi-material list collapses into a single compact row and opens full modal on click
  const strip = md.getByTestId('ai-compact-material-strip').first();
  await expect(strip).toBeVisible();
  await expect(strip).toContainText('全部 4 种');
  await strip.click();
  const matModal = page.getByTestId('ai-material-list-modal');
  await expect(matModal).toBeVisible();
  await expect(matModal).toContainText('混沌之爪');
  await expect(matModal).toContainText('蛮神心脏');
  await expect(matModal).toContainText('世界树之种');
  await expect(matModal).toContainText('凶骨');
  await checkNoHorizontalOverflow(page);
  // Clicking an item inside the modal closes modal and navigates into Chaldea Wiki
  await matModal.getByTestId('ai-material-modal-item-6517').click();
  await expect(matModal).toBeHidden();
  await expect(page.locator('#fgaa-page-chaldea')).toBeVisible();

  // Return to AI chat and verify remaining deep links
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await page.getByRole('button', { name: 'AI 显示优化验证' }).first().click();
  await checkNoHorizontalOverflow(page);

  // Clicking in-app deep link jumps directly to Battle Library
  await page.locator('.fgaa-ai-markdown').first().getByRole('button', { name: /前往战斗配置库/ }).click();
  await expect(page.locator('#fgaa-page-battle')).toBeVisible();

  // Go back to AI chat and click Settings -> AI jump
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await page.getByRole('button', { name: 'AI 显示优化验证' }).first().click();
  await page.locator('.fgaa-ai-markdown').first().getByRole('button', { name: /打开 AI 设置/ }).click();
  await expect(page.locator('#fgaa-page-settings')).toBeVisible();
  await checkNoHorizontalOverflow(page);
});

test('Android portrait (390x844) & landscape (844x390) AI layout uses full width with zero wasted margins', async ({
  page,
}) => {
  const payload = buildSeedSessionsPayload(SAMPLE_ASSISTANT_MARKDOWN);
  await page.addInitScript((seed) => {
    (window as unknown as Record<string, unknown>).__FGAA_ANDROID__ = true;
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem('fgaa_ai_store_v1:default:CN:sessions', seed);
  }, payload);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  // Navigate to AI Assistant via mobile bottom nav
  await page.getByRole('tab', { name: 'AI 助手', exact: true }).click();
  await expect(page.locator('#fgaa-page-assistant')).toBeVisible();

  // C-P0-3: Open seeded session from mobile recent-sessions drawer trigger (history tab converged)
  await expect(page.locator('#fgaa-ai-tab-history')).toHaveCount(0);
  await page.getByTestId('fgaa-ai-mobile-history-btn').click();
  await page.getByRole('button', { name: /AI 显示优化验证/ }).first().click();

  const mobileMd = page.locator('.fgaa-ai-markdown').first();
  await expect(mobileMd).toBeVisible();

  // Verify no accidental strikethrough on mobile either
  const delTexts = await mobileMd.locator('del').allTextContents();
  expect(delTexts).toEqual(['旧版碎石建议']);

  // Card should utilize >= 92% of 390px viewport width (eliminating wasted mobile side margins)
  const cardBox = await mobileMd.evaluate((el) => {
    const card = el.closest('.bg-bg-secondary') ?? el;
    const rect = card.getBoundingClientRect();
    return { left: rect.left, right: rect.right, width: rect.width, vw: window.innerWidth };
  });
  expect(cardBox.width).toBeGreaterThanOrEqual(360);
  expect(cardBox.left).toBeLessThanOrEqual(12);
  expect(cardBox.vw - cardBox.right).toBeLessThanOrEqual(12);
  await checkNoHorizontalOverflow(page);

  // Verify Mooncell web viewer & compact material modal work cleanly on 390px Android portrait
  await mobileMd.getByTestId('ai-mooncell-link-chip').first().click();
  const mobileWebModal = page.getByTestId('in-app-web-viewer-modal');
  await expect(mobileWebModal).toBeVisible();
  await expect(mobileWebModal.getByTestId('in-app-web-viewer-external-btn')).toBeVisible();
  await checkNoHorizontalOverflow(page);
  await mobileWebModal.getByRole('button', { name: '关闭网页视图' }).click();
  await expect(mobileWebModal).toBeHidden();

  await mobileMd.getByTestId('ai-compact-material-strip').first().click();
  const mobileMatModal = page.getByTestId('ai-material-list-modal');
  await expect(mobileMatModal).toBeVisible();
  await checkNoHorizontalOverflow(page);
  await mobileMatModal.getByRole('button', { name: '关闭素材列表' }).click();
  await expect(mobileMatModal).toBeHidden();

  // Landscape 844x390 check
  await page.setViewportSize({ width: 844, height: 390 });
  await checkNoHorizontalOverflow(page);
});
