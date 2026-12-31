import { test, expect, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import zh from '../src/i18n/locales/fgaa-zh-CN';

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

const MOCK_CHALDEA_STATUS = {
  phase: 'ready',
  ready: true,
  hasCache: true,
  dataVersion: 20261223,
  updatedUtc: '2026-12-23T00:00:00Z',
  progress: 1,
  completedFiles: 5,
  totalFiles: 5,
  currentFile: '',
  detail: 'ready',
  error: null,
  mirrorCn: false,
  atlasMirrorCn: false,
  servantCount: 1,
  ceCount: 1,
  itemCount: 1,
  mcCount: 1,
  ccCount: 1,
  cacheSizeBytes: 512000,
};

const MOCK_SECTION_PAYLOADS: Record<string, Record<string, unknown>> = {
  core: {
    schemaVersion: 2,
    dataVersion: 20261223,
    updatedUtc: '2026-12-23T00:00:00Z',
    servants: [
      {
        id: 100100,
        collectionNo: 2,
        nameCn: '阿尔托莉雅·潘德拉贡',
        nameJp: 'アルトリア・ペンドラゴン',
        nameEn: 'Altria Pendragon',
        aliases: ['呆毛王', 'Saber'],
        classId: 1,
        className: 'Saber',
        rarity: 5,
        cost: 16,
        cards: [1, 2, 2, 3, 3],
        npCard: 2,
        npType: 'aoe',
        atkMax: 11221,
        hpMax: 15150,
        gender: 'female',
        attribute: 'earth',
        traitIds: [2, 1000, 2001],
        icon: null,
        classIcon: null,
        obtain: 'permanent',
        svtType: 'normal',
        shardFile: 'servants-1.json',
      },
    ],
    traitCatalog: [
      { id: 2, name: '女性', category: 'gender', servantCount: 1, enemyCount: 1 },
      { id: 2001, name: '龙', category: 'trait', servantCount: 1, enemyCount: 1 },
    ],
    classNames: { '1': 'Saber' },
  },
  craftEssences: {
    dataVersion: 20261223,
    craftEssences: [
      {
        id: 9400140,
        collectionNo: 48,
        nameCn: '黑之圣杯',
        nameJp: '黒の聖杯',
        nameEn: 'The Black Grail',
        aliases: ['黑杯'],
        rarity: 5,
        cost: 12,
        atkMax: 2400,
        hpMax: 0,
        icon: null,
        equipFace: null,
        category: 'normal',
        bondSvtId: null,
        skillBrief: '自身的宝具威力提升60%',
        shardFile: 'ces-1.json',
      },
    ],
  },
  items: {
    dataVersion: 20261223,
    items: [
      {
        id: 6503,
        nameCn: '英雄之证',
        nameJp: '英雄の証',
        nameEn: "Proof of Hero",
        aliases: ['井盖'],
        rarity: 1,
        itemType: 'tdPoint',
        category: 'material',
        icon: null,
        detail: '证明其为英雄的印记',
        priority: 1,
      },
    ],
  },
  misc: {
    dataVersion: 20261223,
    mysticCodes: [
      {
        id: 20,
        nameCn: '极地用迦勒底制服',
        nameJp: '極地用カルデア制服',
        nameEn: 'Arctic Region Chaldea Uniform',
        aliases: ['极地服'],
        icon: null,
        masterFaceMale: null,
        masterFaceFemale: null,
        skillNames: ['紧急治疗', '迦勒底战斗服·强化', '闪避'],
      },
    ],
    commandCodes: [
      {
        id: 840001,
        collectionNo: 1,
        nameCn: '八叶之镜',
        nameJp: '八葉の鏡',
        nameEn: 'Eight-Leaf Mirror',
        aliases: [],
        rarity: 5,
        icon: null,
        skillBrief: '刻印指令卡攻击时解除1个弱化状态',
      },
    ],
  },
  enemies: {
    dataVersion: 20261223,
    enemies: [
      {
        id: 990001,
        nameCn: '影从者·阿尔托莉雅',
        nameJp: 'シャドウサーヴァント',
        nameEn: 'Shadow Servant Altria',
        classId: 1,
        className: 'Saber',
        rarity: 5,
        attribute: 'earth',
        gender: 'female',
        svtType: 'enemy',
        traitIds: [2, 2001],
        icon: null,
        classIcon: null,
        hasDetail: false,
      },
    ],
  },
};

const MOCK_SERVANT_DETAIL = {
  id: 100100,
  collectionNo: 2,
  name: '阿尔托莉雅·潘德拉贡',
  nameCn: '阿尔托莉雅·潘德拉贡',
  nameJp: 'アルトリア・ペンドラゴン',
  nameEn: 'Altria Pendragon',
  aliases: ['呆毛王'],
  classId: 1,
  className: 'Saber',
  classIcon: null,
  rarity: 5,
  cost: 16,
  lvMax: 90,
  gender: '女性',
  attribute: '地',
  policy: '秩序',
  personality: '善',
  cv: '川澄绫子',
  illustrator: '武内崇',
  obtain: '常驻',
  icon: null,
  portraits: [],
  cards: [1, 2, 2, 3, 3],
  cardHits: { buster: 1, arts: 2, quick: 2, extra: 3 },
  atkBase: 1734,
  atkMax: 11221,
  hpBase: 2222,
  hpMax: 15150,
  starAbsorb: 102,
  starGen: 10,
  instantDeathChance: 21,
  npGainAtk: 0.86,
  npGainDef: 3,
  params: { str: 'B', end: 'B', agi: 'B', mana: 'A', luck: 'A+', np: 'A++' },
  traits: ['女性', '龙', '亚瑟'],
  traitItems: [
    { id: 2, name: '女性' },
    { id: 2001, name: '龙' },
  ],
  noblePhantasms: [
    {
      id: 100101,
      slot: 1,
      strengthStatus: 2,
      priority: 1,
      card: 2,
      rank: 'A++',
      npTypeLabel: '对城宝具',
      npCategory: 'aoe',
      name: '誓约胜利之剑',
      originalName: '約束された勝利の剣',
      ruby: 'Excalibur',
      detail: '对敌方全体发动强力攻击',
      npHits: 1,
      effects: [],
      isDefault: true,
      releasedInRegion: true,
    },
  ],
  activeSkills: [
    {
      id: 10011,
      slot: 1,
      strengthStatus: 0,
      priority: 1,
      name: '领导力',
      originalName: 'カリスマ',
      icon: null,
      coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
      detail: '己方全体攻击力提升(3回合)',
      effects: [],
      isDefault: true,
      releasedInRegion: true,
    },
  ],
  classPassives: [],
  appendSkills: [],
  ascensionMaterials: [],
  skillMaterials: [],
  appendMaterials: [],
  totalAscensionSkillMaterials: [],
  totalQp: 0,
  bondCeId: null,
  bondCeName: null,
  bondCeIcon: null,
  costumes: [],
  mcLink: null,
};

function attachErrorCollectors(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (text.includes('favicon.ico') || text.includes('/api/ws')) return;
      consoleErrors.push(text);
    }
  });

  return { pageErrors, consoleErrors };
}

test.describe('Startup Performance, Per-Locale Lazy i18n & On-Demand Chaldea Wiki Sections E2E', () => {
  test('Loads only active locale on boot, dynamically switches zh-CN -> en-US -> ja-JP, and fetches Chaldea Wiki sections & detail views on demand', async ({
    page,
  }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 1280, height: 720 });
    const { pageErrors, consoleErrors } = attachErrorCollectors(page);

    const requestedJsChunks: string[] = [];
    const requestedSections: string[] = [];
    const requestedServantDetails: number[] = [];

    page.on('request', (req) => {
      const url = req.url();
      const match = url.match(/\/assets\/([^/?#]+\.js)$/);
      if (match) {
        requestedJsChunks.push(match[1]);
      }
    });

    const pi = createFgaInterface();
    pi.languages = { zh_cn: 'i18n/zh-CN.json' };
    const flatZh = flattenTranslations(zh as unknown as Record<string, unknown>);
    let rev = 1;
    let storedConfig: Record<string, unknown> = {
      version: '1.0',
      instances: [{ id: 'perf-e2e', name: '配置 1', tasks: [] }],
      settings: { language: 'zh-CN', theme: 'dark', onboardingCompleted: true },
      lastActiveInstanceId: 'perf-e2e',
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

    // Exact Phase C Chaldea wire endpoints (single dispatcher avoids Playwright LIFO route shadowing)
    await page.route('**/api/chaldea/**', (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path.endsWith('/api/chaldea/status')) {
        return route.fulfill({ json: MOCK_CHALDEA_STATUS });
      }
      const indexMatch = path.match(/\/api\/chaldea\/index\/([^/]+)$/);
      if (indexMatch) {
        const section = decodeURIComponent(indexMatch[1]);
        requestedSections.push(section);
        const payload = MOCK_SECTION_PAYLOADS[section];
        if (!payload) {
          return route.fulfill({ status: 400, json: { error: `unknown section ${section}` } });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(payload),
        });
      }
      if (/\/api\/chaldea\/servant\/\d+\/lore$/.test(path)) {
        return route.fulfill({ json: { profiles: [], voices: [] } });
      }
      const svtMatch = path.match(/\/api\/chaldea\/servant\/(\d+)$/);
      if (svtMatch) {
        requestedServantDetails.push(Number(svtMatch[1]));
        return route.fulfill({ json: MOCK_SERVANT_DETAIL });
      }
      return route.fulfill({ json: {} });
    });
    if (typeof page.routeWebSocket === 'function') {
      await page.routeWebSocket('**/api/ws', () => {});
    }

    await page.addInitScript(() => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.setItem(
        'mxu-config-FGAA',
        JSON.stringify({
          version: '1.0',
          instances: [{ id: 'perf-e2e', name: '配置 1', tasks: [] }],
          settings: { language: 'zh-CN', theme: 'dark', onboardingCompleted: true },
          lastActiveInstanceId: 'perf-e2e',
        }),
      );
    });

    // =========================================================================
    // 1. Initial Boot: ONLY active zh-CN locale chunk loaded, ZERO raw i18n keys
    // =========================================================================
    await page.goto('/');
    await expect(page.getByRole('tab', { name: '战斗配置', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: '全局设置', exact: true })).toBeVisible();

    const bootChunks = [...requestedJsChunks];
    expect(
      bootChunks.some((name) => /^zh-CN-.*\.js$/.test(name)),
      `Active locale zh-CN chunk must load on boot; loaded=${bootChunks.join(', ')}`,
    ).toBe(true);
    for (const inactive of ['zh-TW', 'ja-JP', 'ko-KR']) {
      expect(
        bootChunks.some((name) => name.startsWith(`${inactive}-`)),
        `Inactive locale ${inactive} chunk must NOT load on zh-CN boot; loaded=${bootChunks.join(', ')}`,
      ).toBe(false);
    }
    // Secondary heavy views must NOT be loaded on initial Automation boot
    for (const deferred of ['WikiDetailViews-', 'WikiTraitFilterView-', 'LaplaceVerticalEditor-']) {
      expect(
        bootChunks.some((name) => name.startsWith(deferred)),
        `Deferred chunk ${deferred} must NOT load on initial boot; loaded=${bootChunks.join(', ')}`,
      ).toBe(false);
    }

    // Assert zero raw i18n keys rendered on first paint
    const bootText = await page.locator('body').innerText();
    expect(bootText).not.toMatch(/\b(?:fgaa:|settings\.appearance|wiki\.nav\.|shell\.nav\.)/);

    // =========================================================================
    // 2. Dynamic Language Switching: zh-CN -> en-US -> ja-JP -> zh-CN
    // =========================================================================
    await page.getByRole('tab', { name: '全局设置', exact: true }).click();
    const appearanceBtn = page.locator('#settings-cat-appearance');
    if (await appearanceBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await appearanceBtn.click();
    } else {
      await page.getByRole('button', { name: /外观/ }).first().click();
    }

    const langSelect = page.locator('#section-appearance select').first();
    await expect(langSelect).toBeVisible();

    // Switch to en-US -> verify en-US chunk loads & English UI renders cleanly
    await langSelect.selectOption('en-US');
    await expect(page.locator('#section-appearance h2')).toHaveText(/Appearance/i);
    await expect(page.getByRole('tab', { name: /Battle/i })).toBeVisible();
    expect(
      requestedJsChunks.some((name) => /^en-US-.*\.js$/.test(name)),
      `en-US locale chunk should load on switch; loaded=${requestedJsChunks.join(', ')}`,
    ).toBe(true);
    const enText = await page.locator('body').innerText();
    expect(enText).not.toMatch(/\b(?:fgaa:|settings\.appearance|settings\.language|wiki\.nav\.)/);

    // Switch to ja-JP -> verify ja-JP chunk loads & Japanese UI renders cleanly
    await langSelect.selectOption('ja-JP');
    await expect(page.locator('#section-appearance h2')).toHaveText(/外観/);
    expect(
      requestedJsChunks.some((name) => /^ja-JP-.*\.js$/.test(name)),
      `ja-JP locale chunk should load on switch; loaded=${requestedJsChunks.join(', ')}`,
    ).toBe(true);
    const jaText = await page.locator('body').innerText();
    expect(jaText).not.toMatch(/\b(?:fgaa:|settings\.appearance|settings\.language|wiki\.nav\.)/);

    // Switch back to zh-CN
    await langSelect.selectOption('zh-CN');
    await expect(page.getByRole('tab', { name: '战斗配置', exact: true })).toBeVisible();

    // =========================================================================
    // 3. Chaldea Wiki Tab: ONLY /api/chaldea/index/core on initial Servants view
    // =========================================================================
    await page.getByRole('tab', { name: 'Chaldea', exact: true }).click();
    await expect(page.getByText('阿尔托莉雅·潘德拉贡').first()).toBeVisible({ timeout: 8000 });

    // Confirm ONLY 'core' was requested on initial Servants view!
    expect(requestedSections).toContain('core');
    expect(requestedSections).not.toContain('craftEssences');
    expect(requestedSections).not.toContain('items');
    expect(requestedSections).not.toContain('misc');
    expect(requestedSections).not.toContain('enemies');

    // Click Craft Essences -> fetches ONLY 'craftEssences'
    await page.getByRole('button', { name: '概念礼装', exact: true }).click();
    await expect(page.getByText('黑之圣杯').first()).toBeVisible();
    expect(requestedSections).toContain('craftEssences');
    expect(requestedSections).not.toContain('items');
    expect(requestedSections).not.toContain('misc');
    expect(requestedSections).not.toContain('enemies');

    // Click Items -> fetches ONLY 'items'
    await page.getByRole('button', { name: '素材道具', exact: true }).click();
    await expect(page.getByText('英雄之证').first()).toBeVisible();
    expect(requestedSections).toContain('items');
    expect(requestedSections).not.toContain('misc');
    expect(requestedSections).not.toContain('enemies');

    // Click Mystic Codes -> fetches ONLY 'misc'
    await page.getByRole('button', { name: '魔术礼装', exact: true }).click();
    await expect(page.getByText('极地用迦勒底制服').first()).toBeVisible();
    const miscFetchCountAfterMc = requestedSections.filter((s) => s === 'misc').length;
    expect(miscFetchCountAfterMc).toBe(1);
    expect(requestedSections).not.toContain('enemies');

    // Click Command Codes -> reuses already-loaded 'misc' (zero duplicate fetch!)
    await page.getByRole('button', { name: '指令纹章', exact: true }).click();
    await expect(page.getByText('八叶之镜').first()).toBeVisible();
    expect(requestedSections.filter((s) => s === 'misc').length).toBe(1);
    expect(requestedSections).not.toContain('enemies');

    // =========================================================================
    // 4. Trait Filter -> lazily loads WikiTraitFilterView + /api/chaldea/index/enemies
    // =========================================================================
    await page.getByRole('button', { name: '从者图鉴', exact: true }).click();
    await expect(page.getByText('阿尔托莉雅·潘德拉贡').first()).toBeVisible();

    await page.getByRole('button', { name: '筛选', exact: true }).click();
    const advancedComboBtn = page.getByTestId('servant-trait-open-advanced-btn');
    await expect(advancedComboBtn).toContainText('高级条件组合');
    await advancedComboBtn.click();
    await expect
      .poll(() => requestedSections.includes('enemies'), { timeout: 5000 })
      .toBe(true);
    await expect
      .poll(() => requestedJsChunks.some((name) => name.startsWith('WikiTraitFilterView-')), {
        timeout: 5000,
      })
      .toBe(true);
    // Navigate back from Trait Filter to Servants list (closes restored filter modal if present)
    await page.getByRole('button', { name: /返回/ }).first().click();
    const restoredFilterDialog = page.getByRole('dialog');
    if (await restoredFilterDialog.isVisible({ timeout: 2000 }).catch(() => false)) {
      await page.keyboard.press('Escape');
      await expect(restoredFilterDialog).toHaveCount(0);
    }
    await expect(page.getByText('阿尔托莉雅·潘德拉贡').first()).toBeVisible();

    // =========================================================================
    // 5. Clicking Servant Row -> lazily loads WikiDetailViews cleanly
    // =========================================================================
    await page.getByText('阿尔托莉雅·潘德拉贡').first().click();
    await expect(page.getByText('誓约胜利之剑').first()).toBeVisible({ timeout: 8000 });
    await expect(page.getByText('川澄绫子').first()).toBeVisible();
    expect(requestedServantDetails).toContain(100100);
    expect(
      requestedJsChunks.some((name) => name.startsWith('WikiDetailViews-')),
      `WikiDetailViews chunk should lazily load on servant click; loaded=${requestedJsChunks.join(', ')}`,
    ).toBe(true);

    expect(pageErrors, `Uncaught pageerrors: ${pageErrors.join('; ')}`).toEqual([]);
    expect(consoleErrors, `Unexpected console.errors: ${consoleErrors.join('; ')}`).toEqual([]);
  });
});
