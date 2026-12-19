import { test, expect } from '@playwright/test';

for (const viewport of [{ width: 1360, height: 900 }, { width: 844, height: 390 }]) {
  test(`one MXU settings index contains framework, FGA and Chaldea at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem('mxu-language', 'zh-CN'));
    await page.goto('/');
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    const root=page.locator('#fgaa-page-settings');
    const nav=root.getByRole('navigation',{name:'设置',exact:true});
    await expect(root.locator('nav')).toHaveCount(1);
    for(const label of ['外观','通用','快捷键','FGA','Chaldea'])
      await expect(nav.getByRole('button',{name:label,exact:true})).toBeVisible();
    await nav.getByRole('button',{name:'FGA',exact:true}).click();
    const surface=root.locator('.fga-global-settings'),content=surface.locator('.fga-settings-content');
    const n=(await nav.boundingBox())!,c=(await content.boundingBox())!;
    expect(n.x+n.width).toBeLessThanOrEqual(c.x);
    expect(c.x+c.width).toBeCloseTo(viewport.width-24,0);
    await expect(surface.locator('nav')).toHaveCount(0);
    await expect(content).toHaveCSS('overflow-y','visible');
    await expect(surface.getByRole('group',{name:'战斗与停止条件',exact:true})).not.toHaveAttribute('hidden');
    await expect(surface.getByRole('group',{name:'高级',exact:true})).not.toHaveAttribute('hidden');
    await nav.getByRole('button',{name:'Chaldea',exact:true}).click();
    await expect(root.locator('#section-fgaa-chaldea')).toBeVisible();
    await expect(root.locator('nav')).toHaveCount(1);
    await nav.getByRole('button',{name:'外观',exact:true}).click();
    await expect(page.getByRole('heading',{name:'设置',exact:true})).toHaveCount(0);
    await page.screenshot({path:`test-results/settings-layout-${viewport.width}.png`});
  });
}
