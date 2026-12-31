import { test, expect } from '@playwright/test';

async function checkNoHorizontalOverflow(page: import('@playwright/test').Page) {
  const overflow = await page.evaluate(() => {
    return document.documentElement.scrollWidth - document.documentElement.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(2);
}

test('Desktop AI settings preset picker, model picker, dual model, light & dark modes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
  await page.goto('/');

  await page.getByRole('tab', { name: '全局设置', exact: true }).click();
  const root = page.locator('#fgaa-page-settings');
  await root.getByRole('navigation', { name: '设置', exact: true }).getByRole('button', { name: 'AI 助手', exact: true }).click();

  // Open provider preset picker modal
  await page.getByTestId('ai-add-provider-btn').click();
  const presetModal = page.getByTestId('ai-provider-preset-modal');
  await expect(presetModal).toBeVisible();
  await expect(presetModal).toHaveAttribute('role', 'dialog');
  await expect(presetModal).toHaveAttribute('aria-modal', 'true');

  // Filter by merged Cloud presets (no domestic/international split) and select DeepSeek
  await expect(presetModal.getByRole('tab', { name: '国内推荐', exact: true })).toHaveCount(0);
  await expect(presetModal.getByRole('tab', { name: '国际主流', exact: true })).toHaveCount(0);
  await presetModal.getByRole('tab', { name: '在线服务', exact: true }).click();
  await page.screenshot({ path: 'test-results/ai-settings-preset-modal-light.png' });
  await presetModal.locator('input').fill('DeepSeek');
  await presetModal.getByRole('option', { name: /DeepSeek/ }).first().click();

  // Now in provider detail subpage: built-in preset keeps advanced API endpoint collapsed by default (S-P2-1)
  await expect(presetModal).toBeHidden();
  const advancedApiToggle = root
    .getByTestId('ai-provider-advanced-api-card')
    .getByRole('button', { name: /高级接口参数/ });
  await expect(advancedApiToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(root.getByTestId('ai-provider-resolved-endpoint')).toHaveCount(0);
  await advancedApiToggle.click();
  await expect(advancedApiToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(root.getByText('POST https://api.deepseek.com/v1/chat/completions')).toBeVisible();
  await expect(root.getByRole('switch', { name: '允许向此服务发送所选账号的养成摘要' })).toBeChecked();
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: 'test-results/ai-settings-provider-detail-light.png' });

  // Open model picker modal and add a custom model ID
  await page.getByTestId('ai-open-model-picker').click();
  const modelModal = page.getByTestId('ai-model-picker-modal');
  await expect(modelModal).toBeVisible();
  await expect(modelModal).toHaveAttribute('role', 'dialog');
  await page.screenshot({ path: 'test-results/ai-settings-model-modal-light.png' });

  const customInput = modelModal.getByPlaceholder(/输入任意模型 ID/);
  await customInput.fill('deepseek-custom-test');
  await modelModal.getByRole('button', { name: '添加', exact: true }).click();
  await modelModal.getByRole('button', { name: '完成', exact: true }).click();
  await expect(modelModal).toBeHidden();

  // Custom model should appear as default in provider detail
  await expect(root.getByText('deepseek-custom-test').first()).toBeVisible();

  // Save config and return to AI settings root
  await root.getByRole('button', { name: '保存 AI 设置', exact: true }).click();
  await root.getByRole('button', { name: 'AI 助手', exact: true }).last().click();
  await expect(root.getByRole('button', { name: /DeepSeek/ }).first()).toBeVisible();
  await page.screenshot({ path: 'test-results/ai-settings-root-light.png' });

  // Switch to real Dark Theme via Settings -> 外观 -> 深色
  const nav = root.getByRole('navigation', { name: '设置', exact: true });
  await nav.getByRole('button', { name: '外观', exact: true }).click();
  await root.getByRole('button', { name: '深色', exact: true }).click();
  await nav.getByRole('button', { name: 'AI 助手', exact: true }).click();

  await root.getByRole('button', { name: /DeepSeek/ }).first().click();
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: 'test-results/ai-settings-provider-detail-dark.png' });

  await page.getByTestId('ai-open-model-picker').click();
  await expect(modelModal).toBeVisible();
  await page.screenshot({ path: 'test-results/ai-settings-model-modal-dark.png' });
  await modelModal.getByRole('button', { name: '完成', exact: true }).click();

  await root.getByRole('button', { name: 'AI 助手', exact: true }).last().click();

  // Verify Dual-Model subpage lists multiple models under the same provider
  await root.getByText('规划与执行模型').click();
  const plannerSelect = root.getByRole('combobox', { name: '规划模型', exact: true });
  const executorSelect = root.getByRole('combobox', { name: '执行模型', exact: true });
  await expect(plannerSelect).toBeVisible();
  await expect(executorSelect).toBeVisible();
  await expect(plannerSelect.locator('option', { hasText: 'deepseek-custom-test' })).toHaveCount(1);
  await expect(executorSelect.locator('option', { hasText: 'deepseek-custom-test' })).toHaveCount(1);
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: 'test-results/ai-settings-dual-model-dark.png' });
});

test('Mobile Android AI settings single topbar and no overflow in portrait & landscape', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    Object.defineProperty(window, '__FGAA_ANDROID__', { value: true });
  });
  await page.goto('/');

  const skipBtn = page.locator('#fgaa-chaldea-startup-skip');
  if (await skipBtn.isVisible().catch(() => false)) await skipBtn.click();

  await page.locator('#fgaa-mobile-menu-button').click();
  await page.locator('#fgaa-drawer-section-settings').click();
  await page.locator('#fgaa-drawer-settings').click();

  const root = page.locator('#fgaa-page-settings');
  await root.locator('#settings-cat-fgaa-ai').click();
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);

  await page.getByTestId('ai-add-provider-btn').click();
  const presetModal = page.getByTestId('ai-provider-preset-modal');
  await expect(presetModal).toBeVisible();
  await checkNoHorizontalOverflow(page);

  await presetModal.getByRole('tab', { name: '本地部署', exact: true }).click();
  await presetModal.getByText('Ollama (Local)', { exact: true }).first().click();

  // Provider detail subpage on Android: strictly ONE topbar (single topbar iron law)
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await expect(page.locator('#fgaa-mobile-back-button')).toBeVisible();
  const mobileAdvancedApiToggle = root
    .getByTestId('ai-provider-advanced-api-card')
    .getByRole('button', { name: /高级接口参数/ });
  await expect(mobileAdvancedApiToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(root.getByTestId('ai-provider-resolved-endpoint')).toHaveCount(0);
  await mobileAdvancedApiToggle.click();
  await expect(mobileAdvancedApiToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(root.getByText('POST http://127.0.0.1:11434/v1/chat/completions')).toBeVisible();
  await checkNoHorizontalOverflow(page);
  await page.screenshot({ path: 'test-results/ai-settings-mobile-390.png' });

  // Landscape mobile check (844x390)
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator('header.fgaa-mobile-topbar')).toHaveCount(1);
  await checkNoHorizontalOverflow(page);
});
