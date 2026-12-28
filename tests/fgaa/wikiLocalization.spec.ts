import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { createFgaInterface } from '../../src/fgaa/taskInterface';

const ARTIFACT_DIR =
  'C:/Users/hepta/.gemini/antigravity/brain/9672ea86-42db-4458-aecc-dba45c37b65e';

async function dismissBootScreen(page: Page) {
  const chaldeaTab = page.locator('#fgaa-tab-chaldea');
  for (let i = 0; i < 30; i += 1) {
    if (await chaldeaTab.isVisible().catch(() => false)) return;
    const legacySkip = page.locator('#fgaa-chaldea-startup-skip');
    if (await legacySkip.isVisible().catch(() => false)) {
      await legacySkip.click().catch(() => {});
    }
    const skipBtn = page.getByRole('button', { name: /跳过此项|进入应用|跳过/ }).first();
    if (await skipBtn.isVisible().catch(() => false)) {
      await skipBtn.click().catch(() => {});
    }
    await page.waitForTimeout(200);
  }
}

async function setupWikiLocMocks(page: Page) {
  page.on('pageerror', (err) => console.error('[PAGEERROR]', err));
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: createFgaInterface() }));

  await page.addInitScript(() => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem('fgaa-wiki-region', 'jp');

    let locConfig = {
      version: 1,
      globalAutoUpdate: {
        enabled: true,
        checkOnStartup: true,
        checkAfterChaldeaSync: true,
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
          id: 'sub-jp-2026',
          name: '日服 2025-2026 新从者全量汉化仓',
          description: '持续同步日服最新实装从者的技能、羁绊与 Whisper+人工校对语音。',
          enabled: true,
          priority: 0,
          repoRef: {
            owner: 'fgo-community',
            repo: 'fgo-jp-localization-zh',
            ref: 'main',
            subpath: '',
            canonicalUrl: 'https://github.com/fgo-community/fgo-jp-localization-zh',
          },
          discussionUrl: 'https://github.com/Heptagon196/FGAA/discussions/202',
          targetLocale: 'zh-CN',
          enabledModules: [
            'basicAndSkills',
            'bondLore',
            'voiceTranscriptsJp',
            'voiceTranslationsZh',
          ],
          syncScope: 'missing_official_only',
          autoUpdatePolicy: 'auto_apply_safe',
          tracking: {
            lastCommitSha: '9f8e7d6c5b',
            lastTreeSha: '1a2b3c4d',
            subtreeFingerprint: 'fp-2026',
            etag: '"W/etag-2026"',
            lastCheckedAt: '2026-12-21T10:30:00Z',
            lastSyncedAt: '2026-12-21T10:30:00Z',
            lastError: null,
            trackedFiles: {},
          },
          stats: {
            servantCount: 86,
            entityCount: 12,
            lastBatchAdded: 3,
            lastBatchUpdated: 2,
            lastBatchRemoved: 0,
          },
        },
        {
          id: 'sub-voice-asr',
          name: '全从者语音 Whisper-Kotoba 转写与校对仓',
          description: '专注补全官方缺失字幕的战斗与个人空间语音日文转写。',
          enabled: true,
          priority: 1,
          repoRef: {
            owner: 'fgo-community',
            repo: 'fgo-voice-transcripts-jp',
            ref: 'main',
            subpath: 'servants',
            canonicalUrl: 'https://github.com/fgo-community/fgo-voice-transcripts-jp/tree/main/servants',
          },
          discussionUrl: null,
          targetLocale: 'zh-CN',
          enabledModules: ['voiceTranscriptsJp', 'voiceTranslationsZh'],
          syncScope: 'all_servants',
          autoUpdatePolicy: 'notify_only',
          tracking: {
            lastCommitSha: 'aa11bb22',
            lastTreeSha: 'cc33dd44',
            subtreeFingerprint: 'fp-voice',
            etag: '"W/etag-voice"',
            lastCheckedAt: '2026-12-21T09:15:00Z',
            lastSyncedAt: '2026-12-21T09:15:00Z',
            lastError: null,
            trackedFiles: {},
          },
          stats: {
            servantCount: 214,
            entityCount: 0,
            lastBatchAdded: 5,
            lastBatchUpdated: 1,
            lastBatchRemoved: 0,
          },
        },
      ],
      singlePacks: [
        {
          packId: 'pack-406200',
          svtId: 406200,
          collectionNo: 428,
          servantName: '阿瓦隆的旅人',
          title: '[汉化][No.428][技/绊/语JP/语CN] 阿瓦隆的旅人',
          enabled: true,
          enabledModules: ['basicAndSkills', 'bondLore', 'voiceTranscriptsJp', 'voiceTranslationsZh'],
          quality: 'human_proofread',
          author: 'chaldea_translator',
          sourceKind: 'discussion',
          originUrl: 'https://github.com/Heptagon196/FGAA/discussions/201',
          contentSha256: 'deadbeef',
          installedAt: '2026-12-21T08:00:00Z',
        },
      ],
    };

    const mergedIndex = {
      updatedAt: '2026-12-21T10:30:00Z',
      servants: {
        '406200': {
          modules: ['basicAndSkills', 'bondLore', 'voiceTranscriptsJp', 'voiceTranslationsZh'],
          sourceLabels: ['日服 2025-2026 新从者全量汉化仓'],
          nameCn: '阿瓦隆的旅人',
          hasVoiceJp: true,
          hasZh: true,
        },
      },
    };

    const samplePack406200 = {
      schemaVersion: 1,
      kind: 'fgaa.servantLocalizationPack',
      servant: {
        svtId: 406200,
        collectionNo: 428,
        nameJp: 'アヴァロンの旅人',
        nameCn: '阿瓦隆的旅人',
      },
      meta: {
        title: '[汉化][No.428][技/绊/语JP/语CN] 阿瓦隆的旅人',
        targetLocale: 'zh-CN',
        sourceRegion: 'jp',
        modules: ['basicAndSkills', 'bondLore', 'voiceTranscriptsJp', 'voiceTranslationsZh'],
        quality: 'human_proofread',
        author: 'chaldea_translator',
        updatedAt: '2026-12-21T10:00:00Z',
      },
      textFields: {
        'svt:name': '阿瓦隆的旅人',
        'skill:1001:name': '星之吐息 EX',
        'skill:1001:detail': '己方全体攻击力提升(3回合)&NP增加',
        'lore:1:comment': '来自星之内海的神秘旅人，持有引导未来的星光。',
        'voice:battle_1:subtitle': '星光将指引我们前进！',
      },
      voiceTranscripts: {
        battle_1: {
          textJp: '星の光が私たちを導く！',
          origin: 'human_proofread',
          voiceIds: ['0_B010'],
        },
      },
      relatedEntities: [],
    };

    let ugcSettings = {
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
          enabled: true,
          readonly: true,
        },
      ],
    };

    const wikiIndex = {
      dataVersion: 20261221,
      updatedUtc: '2026-12-21T00:00:00Z',
      atlasMirrorCn: true,
      servants: [
        {
          id: 406200,
          collectionNo: 428,
          nameCn: '',
          nameJp: 'アヴァロンの旅人',
          nameEn: 'Traveler of Avalon',
          aliases: ['旅人'],
          classId: 5,
          className: 'Caster',
          rarity: 5,
          cost: 16,
          cards: [1, 1, 1, 2, 3],
          npCard: 1,
          npType: 'support',
          atkMax: 11250,
          hpMax: 14500,
          gender: 'female',
          attribute: 'star',
          traitIds: [2, 203],
          icon: null,
          classIcon: null,
          obtain: 'Limited',
          svtType: 'normal',
          shardFile: 'svt_406200.json',
        },
        {
          id: 100100,
          collectionNo: 2,
          nameCn: '阿尔托莉雅·潘德拉贡',
          nameJp: 'アルトリア・ペンドラゴン',
          nameEn: 'Altria Pendragon',
          aliases: ['呆毛王'],
          classId: 1,
          className: 'Saber',
          rarity: 5,
          cost: 16,
          cards: [1, 1, 2, 2, 3],
          npCard: 2,
          npType: 'aoe',
          atkMax: 11221,
          hpMax: 15150,
          gender: 'female',
          attribute: 'earth',
          traitIds: [2, 201],
          icon: null,
          classIcon: null,
          obtain: 'Permanent',
          svtType: 'normal',
          shardFile: 'svt_100100.json',
        },
      ],
      craftEssences: [],
      items: [],
      mysticCodes: [],
      commandCodes: [],
      classNames: { '1': 'Saber', '5': 'Caster' },
    };

    const servantDetail406200 = {
      id: 406200,
      collectionNo: 428,
      name: 'アヴァロンの旅人',
      nameCn: '',
      nameJp: 'アヴァロンの旅人',
      nameEn: 'Traveler of Avalon',
      classId: 5,
      className: 'Caster',
      rarity: 5,
      cost: 16,
      gender: 'female',
      attribute: 'star',
      policy: 'good',
      personality: 'lawful',
      illustrator: '武内崇',
      cv: '川澄绫子',
      obtain: '期间限定',
      cards: [1, 1, 1, 2, 3],
      cardHits: { arts: 3, buster: 2, quick: 3, extra: 4 },
      atkBase: 1730,
      atkMax: 11250,
      hpBase: 2120,
      hpMax: 14500,
      starAbsorb: 50,
      starGen: 10.8,
      instantDeathChance: 35,
      npGainAtk: 0.56,
      npGainDef: 3,
      params: { str: 'D', end: 'C', agi: 'B', mana: 'EX', luck: 'A', np: 'EX' },
      traits: ['人型', '女性'],
      noblePhantasms: [
        {
          id: 406201,
          slot: 1,
          strengthStatus: 0,
          priority: 1,
          card: 1,
          rank: 'EX',
          npTypeLabel: '对界宝具',
          npCategory: 'support',
          name: '星の導き',
          originalName: '星の導き',
          nameUntranslated: true,
          ruby: 'アヴァロン・ライト',
          detail: '味方全体の攻撃力をアップ',
          detailUntranslated: true,
          npHits: 0,
          effects: [
            {
              label: '攻击力提升',
              target: '己方全体',
              values: ['30%', '35%', '40%', '45%', '50%'],
              isOc: false,
              duration: '3回合',
            },
          ],
        },
      ],
      activeSkills: [
        {
          id: 1001,
          slot: 1,
          strengthStatus: 0,
          priority: 1,
          name: '星の息吹 EX',
          originalName: '星の息吹 EX',
          nameUntranslated: true,
          icon: null,
          coolDown: [7, 7, 7, 7, 7, 6, 6, 6, 6, 5],
          detail: '味方全体の攻撃力をアップ(3T)&NPを増やす',
          detailUntranslated: true,
          effects: [
            {
              label: 'NP增加',
              target: '己方全体',
              values: ['20%', '21%', '22%', '23%', '24%', '25%', '26%', '27%', '28%', '30%'],
              isOc: false,
            },
          ],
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
      portraits: [],
      mcLink: null,
      untranslatedFields: ['svt:name', 'skill:1001:name', 'skill:1001:detail'],
    };

    const servantLore406200 = {
      svtId: 406200,
      profileComments: [
        {
          id: 1,
          condMessage: '羁绊 1 解锁',
          comment: '星の内海より訪れし謎の旅人。',
          commentUntranslated: true,
        },
      ],
      voiceGroups: [
        {
          title: '战斗',
          lines: [
            {
              key: 'battle_1',
              name: '战斗开始 1',
              subtitle: '',
              audioUrls: ['https://example.invalid/voice/battle_1.mp3'],
              voiceIds: ['0_B010'],
            },
          ],
        },
      ],
    };

    const resolved406200 = {
      svtId: 406200,
      textFields: {
        'svt:name': {
          text: '阿瓦隆的旅人',
          provenance: {
            sourceKind: 'subscription',
            sourceId: 'sub-jp-2026',
            sourceLabel: '日服 2025-2026 新从者全量汉化仓',
            quality: 'human_proofread',
          },
        },
        'skill:1001:name': {
          text: '星之吐息 EX',
          provenance: {
            sourceKind: 'local_manual',
            sourceLabel: '本机手动修订',
          },
        },
      },
      voiceTranscripts: {
        battle_1: {
          textJp: '星の光が私たちを導く！',
          origin: 'human_proofread',
          provenance: {
            sourceKind: 'subscription',
            sourceId: 'sub-voice-asr',
            sourceLabel: '全从者语音 Whisper-Kotoba 转写与校对仓',
            quality: 'human_proofread',
          },
          alternatives: [],
        },
      },
      activeSources: [
        {
          id: 'sub-jp-2026',
          kind: 'subscription',
          label: '日服 2025-2026 新从者全量汉化仓',
          quality: 'human_proofread',
          modules: ['basicAndSkills', 'bondLore', 'voiceTranscriptsJp', 'voiceTranslationsZh'],
        },
      ],
      manualFields: {
        'skill:1001:name': '星之吐息 EX',
      },
    };

    Object.defineProperty(window, '__TAURI__', { value: {}, configurable: true });
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', {
      value: { unregisterListener: () => {} },
      configurable: true,
    });
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {
        transformCallback: (fn: (ev: unknown) => void) => {
          const id = Math.floor(Math.random() * 1e9);
          (window as unknown as Record<string, unknown>)[`__cb_${id}`] = fn;
          return id;
        },
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === 'plugin:event|listen' || cmd === 'plugin:event|unlisten') return 1;
          if (cmd === 'chaldea_data_status' || cmd === 'chaldea_get_status' || cmd === 'chaldea_sync_data') {
            return {
              phase: 'ready',
              ready: true,
              hasCache: true,
              dataVersion: 20261221,
              updatedUtc: '2026-12-21T00:00:00Z',
              progress: 1,
              completedFiles: 10,
              totalFiles: 10,
              currentFile: '',
              detail: 'ready',
              error: null,
              mirrorCn: true,
              atlasMirrorCn: true,
              servantCount: 2,
              ceCount: 0,
              itemCount: 0,
              mcCount: 0,
              ccCount: 0,
              cacheSizeBytes: 512000,
            };
          }
          if (cmd === 'chaldea_get_wiki_index') return wikiIndex;
          if (cmd === 'chaldea_get_servant_detail') return servantDetail406200;
          if (cmd === 'chaldea_get_servant_lore') return servantLore406200;
          if (cmd === 'chaldea_get_ai_translation') return null;
          if (cmd === 'fgaa_voice_asr_load_servant_transcript') return null;
          if (cmd === 'fgaa_voice_asr_get_status') {
            return {
              runtimeSupported: true,
              activeModel: 'small',
              models: [],
            };
          }
          if (cmd === 'fgaa_wiki_loc_get_config') return structuredClone(locConfig);
          if (cmd === 'fgaa_wiki_loc_save_config') {
            locConfig = structuredClone(args?.config as typeof locConfig);
            return structuredClone(locConfig);
          }
          if (cmd === 'fgaa_wiki_loc_get_merged_index') return structuredClone(mergedIndex);
          if (cmd === 'fgaa_wiki_loc_resolve_servant') return structuredClone(resolved406200);
          if (cmd === 'fgaa_wiki_loc_import_single_pack') {
            return locConfig.singlePacks[0];
          }
          if (cmd === 'fgaa_wiki_loc_sync_all_repos') {
            return {
              trigger: args?.trigger ?? 'manual',
              checkedCount: locConfig.subscriptions.length,
              updatedRepos: 1,
              pendingNotificationRepos: 0,
              totalAddedServants: 2,
              totalUpdatedServants: 1,
              totalRemovedServants: 0,
              totalConflicts: 0,
              results: [],
              checkedAt: '2026-12-21T10:40:00Z',
            };
          }
          if (cmd === 'fgaa_wiki_loc_export_repo_bundle') {
            return {
              outputPath: 'C:/Users/hepta/Exports/my-fgo-wiki-localization',
              mode: 'directory',
              fileCount: 4,
              sanitizedWarnings: [],
              zipBase64: null,
            };
          }
          if (cmd === 'fgaa_ugc_get_settings') return structuredClone(ugcSettings);
          if (cmd === 'fgaa_ugc_save_settings') {
            ugcSettings = structuredClone(args?.settings as typeof ugcSettings);
            return structuredClone(ugcSettings);
          }
          if (cmd === 'fgaa_ugc_token_status') {
            return {
              configured: false,
              enabled: false,
              login: null,
              tokenHint: null,
              backend: 'windows_credential_manager',
            };
          }
          if (cmd === 'fgaa_ugc_list_discussions') {
            return {
              mode: 'public_html',
              sourceId: 'official',
              kind: 'localization',
              items: [
                {
                  id: 'disc-201',
                  number: 201,
                  title: '[汉化][No.428][技/绊/语JP/语CN] 阿瓦隆的旅人 (アヴァロンの旅人)',
                  url: 'https://github.com/Heptagon196/FGAA/discussions/201',
                  authorLogin: 'chaldea_translator',
                  createdAt: '2026-12-21T08:00:00Z',
                  updatedAt: '2026-12-21T10:00:00Z',
                  categoryName: '图鉴汉化',
                  isMine: false,
                  commentCount: 2,
                  itemType: 'servant_localization',
                  region: 'jp',
                  tags: ['日服新从者', '人工校对'],
                  isRepoReference: false,
                  meta: {
                    schemaVersion: 1,
                    kind: 'fgaa.onlineServantLocalization',
                    svtId: 406200,
                    collectionNo: 428,
                    nameJp: 'アヴァロンの旅人',
                    nameCn: '阿瓦隆的旅人',
                    targetLocale: 'zh-CN',
                    modules: [
                      'basicAndSkills',
                      'bondLore',
                      'voiceTranscriptsJp',
                      'voiceTranslationsZh',
                    ],
                    quality: 'human_proofread',
                    counts: {
                      skillFields: 2,
                      loreFields: 1,
                      voiceJpLines: 1,
                      voiceZhLines: 1,
                      hasBondCe: false,
                    },
                    tags: ['日服新从者'],
                    createdAt: '2026-12-21T08:00:00Z',
                    updatedAt: '2026-12-21T10:00:00Z',
                  },
                },
                {
                  id: 'disc-202',
                  number: 202,
                  title: '[汉化仓][简中][86骑] 日服2025-2026新从者全量汉化与语音转写',
                  url: 'https://github.com/Heptagon196/FGAA/discussions/202',
                  authorLogin: 'fgo_loc_team',
                  createdAt: '2026-12-20T08:00:00Z',
                  updatedAt: '2026-12-21T09:00:00Z',
                  categoryName: '图鉴汉化',
                  isMine: false,
                  commentCount: 5,
                  itemType: 'localization_repo',
                  region: 'jp',
                  tags: ['汉化仓库'],
                  isRepoReference: true,
                  meta: {
                    schemaVersion: 1,
                    kind: 'fgaa.onlineLocalizationRepo',
                    id: 'jp-2026-loc',
                    displayName: '日服2025-2026新从者全量汉化与语音转写',
                    description: '持续跟进日服新从者',
                    targetLocale: 'zh-CN',
                    servantCount: 86,
                    moduleCoverage: [
                      'basicAndSkills',
                      'bondLore',
                      'voiceTranscriptsJp',
                      'voiceTranslationsZh',
                    ],
                    isRepoSubscription: true,
                    previewServants: [],
                    tags: ['汉化仓库'],
                    createdAt: '2026-12-20T08:00:00Z',
                    updatedAt: '2026-12-21T09:00:00Z',
                  },
                },
              ],
              hasNextPage: false,
              nextCursor: null,
              nextPage: null,
              totalCount: 2,
            };
          }
          if (cmd === 'fgaa_ugc_load_discussion') {
            return {
              mode: 'public_html',
              kind: 'localization',
              id: 'disc-201',
              number: 201,
              title: '[汉化][No.428][技/绊/语JP/语CN] 阿瓦隆的旅人 (アヴァロンの旅人)',
              url: 'https://github.com/Heptagon196/FGAA/discussions/201',
              authorLogin: 'chaldea_translator',
              createdAt: '2026-12-21T08:00:00Z',
              updatedAt: '2026-12-21T10:00:00Z',
              introduction: '包含技能、宝具、羁绊资料与全语音日文校对+中文译文。',
              marker: 'servant_localization',
              meta: samplePack406200.meta,
              manifest: { mode: 'compressedInline', revision: 1, sha256: 'abc', compression: 'gzip', encoding: 'base64', byteLength: 1024, compressedByteLength: 420 },
              payload: samplePack406200,
              repoRef: null,
              expectedRepoKind: null,
              isSubscribable: false,
            };
          }
          if (cmd === 'fgaa_ai_load_config') {
            return { providers: [], activeProviderId: null, dualModelEnabled: false };
          }
          if (cmd === 'fgaa_sync_get_config' || cmd === 'fgaa_sync_load_config') {
            return { enabled: false, deviceId: 'pw-mock-device' };
          }
          return null;
        },
      },
    });
  });
}

test('Wiki Localization Drawer, Plaza Filters, Servant List Community Badge, Download Modal, and UGC Settings E2E', async ({
  page,
}) => {
  await setupWikiLocMocks(page);
  await page.goto('/');
  await dismissBootScreen(page);

  // 1. Navigate to Chaldea Wiki tab
  await page.locator('#fgaa-tab-chaldea').click();

  // Verify JP-only servant displays community nameCn ("阿瓦隆的旅人") and subtle "社" badge
  await expect(page.getByText('阿瓦隆的旅人')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('wiki-servant-community-badge-406200')).toBeVisible();

  // 2. Open WikiLocalizationDrawer via toolbar "社区汉化" button
  await page.getByTestId('wiki-open-localization-drawer-btn').click();
  await expect(page.getByTestId('wiki-localization-drawer')).toBeVisible();
  await expect(page.getByTestId('wiki-loc-sub-card-sub-jp-2026')).toBeVisible();
  await expect(page.getByText('日服 2025-2026 新从者全量汉化仓')).toBeVisible();

  // Capture screenshot 1: WikiLocalizationDrawer (Subscribed Repos tab)
  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'wiki_localization_drawer.png'),
    fullPage: false,
  });

  // 3. Switch to Localization Plaza tab & test type/module filters
  await page.getByTestId('wiki-loc-tab-plaza').click();
  await expect(page.getByTestId('wiki-loc-plaza-panel')).toBeVisible();
  await expect(page.getByTestId('fgaa-ugc-loc-type-filter')).toBeVisible();
  await expect(page.getByTestId('fgaa-ugc-loc-module-filter')).toBeVisible();
  await expect(page.getByText('[汉化仓][简中][86骑] 日服2025-2026新从者全量汉化与语音转写')).toBeVisible();

  await page.getByTestId('fgaa-ugc-loc-type-repo').click();
  await expect(page.getByText('[汉化仓][简中][86骑] 日服2025-2026新从者全量汉化与语音转写')).toBeVisible();
  await expect(page.getByText('[汉化][No.428][技/绊/语JP/语CN] 阿瓦隆的旅人 (アヴァロンの旅人)')).toHaveCount(0);

  // 4. Switch to Installed Single Packs & Batch Export Repo Wizard tab
  await page.getByTestId('wiki-loc-tab-packs').click();
  await expect(page.getByTestId('wiki-loc-packs-panel')).toBeVisible();
  await expect(page.getByTestId('wiki-loc-single-pack-pack-406200')).toBeVisible();
  await expect(page.getByTestId('wiki-loc-export-wizard')).toBeVisible();

  // Close drawer (Back button in ConfigSubpage header)
  await page.locator('.fga-config-subpage header button').first().click();
  await expect(page.getByTestId('wiki-localization-drawer')).toHaveCount(0);

  // 5. Open Servant 406200 Detail -> click 社区汉化 -> 下载本从者汉化 -> ServantLocalizationDownloadModal
  await page.getByText('阿瓦隆的旅人').first().click();
  await page.getByRole('button', { name: '社区汉化' }).first().click();
  await page.getByRole('menuitem', { name: '下载本从者汉化' }).first().click();

  await expect(page.getByTestId('servant-localization-download-modal')).toBeVisible();
  await expect(page.getByTestId('servant-loc-candidates')).toBeVisible();

  // Select candidate to reveal module checkboxes, counts, and local conflict preview
  await page.getByRole('button', { name: '选择要应用的模块' }).first().click();
  await expect(page.getByTestId('servant-loc-download-preview')).toBeVisible();
  await expect(page.getByTestId('servant-loc-apply-btn')).toBeVisible();

  // Capture screenshot 2: ServantLocalizationDownloadModal with module selection & conflict warning
  await page.screenshot({
    path: path.join(ARTIFACT_DIR, 'servant_localization_download_modal.png'),
    fullPage: false,
  });

  // Apply 1-click install and verify status confirmation
  await page.getByTestId('servant-loc-apply-btn').click();
  await expect(page.getByText(/已安装社区汉化包/)).toBeVisible();
});
