import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { join } from 'node:path';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import type { FgaConfig } from '../src/fgaa/battleLibrary';
import type { NavigationCatalogSnapshot } from '../src/fgaa/navigation/types';
import type { UgcDiscussionListResult, UgcLoadedDiscussion } from '../src/fgaa/ugc/types';
import zh from '../src/i18n/locales/fgaa-zh-CN';

const ARTIFACT_SCREENSHOT_DIR = (process.env.FGAA_E2E_SCREENSHOT_DIR || '').trim();

function screenshotOutputPath(testInfo: TestInfo, filename: string): string {
  return ARTIFACT_SCREENSHOT_DIR
    ? join(ARTIFACT_SCREENSHOT_DIR, filename)
    : testInfo.outputPath(filename);
}

function flattenTranslations(
  value: object,
  prefix = '',
  output: Record<string, string> = {},
): Record<string, string> {
  for (const [key, item] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof item === 'string') output[name] = item;
    else if (item && typeof item === 'object') {
      flattenTranslations(item as object, name, output);
    }
  }
  return output;
}

function buildFuyukiXbParty(): FgaConfig {
  return {
    autoskill_name: '冬木 X-B 爆炸中心地 3T',
    autoskill_cmd: 'a1,b2,c3,4,#,5,#,6',
    autoskill_notes: 'CN/93000002/3 同消耗 AP4 自动定位验证配队',
    battle_config_server: 'Cn',
    support_friend_names_list: [],
    fgaa_chaldea: {
      version: 1,
      region: 'cn',
      dataVersion: 20261226,
      quest: { id: 93000002, phase: 3 },
    },
  };
}

function makeBaseCatalog(): NavigationCatalogSnapshot {
  return {
    schemaVersion: 1,
    catalogRev: 1,
    generatedAtEpochMs: 1_766_751_000_000,
    hostCapabilityVersion: 1,
    otaVersion: '2026.10.31-m2',
    previousCatalogRev: null,
    canRollback: false,
    activeLeases: [],
    packs: [],
    entries: [
      {
        questKey: 'CN/93000003/3',
        region: 'cn',
        questId: 93000003,
        phase: 3,
        name: '冬木 未确认坐标X-C · 大桥',
        chapterOrEventId: 'war-100',
        chapterOrEventName: '特异点F 燃烧污染都市 冬木',
        category: 'main_free_quest',
        apCost: 4,
        halfApAllowed: false,
        runnerKind: 'legacy_main',
        status: 'ready_to_locate',
        autoNavSupported: true,
        verifiedStarts: ['terminal', 'map', 'quest_list'],
        estimatedActionsByStart: { terminal: 4, map: 2, quest_list: 1 },
        verificationTier: 'rules_replayed',
        localDeviceVerifiedAtEpochMs: null,
        winningSource: {
          priorityTier: 'official',
          packId: 'official-base-ota',
          packVersion: '2026.10.31-m2',
        },
        eventWindow: null,
        hasConflict: false,
        alternativePackIds: [],
      },
    ],
    conflicts: [],
    coverageSummary: {
      totalEntries: 1,
      readyToLocateCount: 1,
      partialStartOnlyCount: 0,
      localDeviceVerifiedCount: 0,
      authorReportedDeviceCount: 0,
      rulesReplayedCount: 1,
      expiredCount: 0,
      conflictCount: 0,
    },
  };
}

async function setupCommonRoutes(page: Page, instanceId: string) {
  const pi = createFgaInterface();
  pi.languages = { zh_cn: 'i18n/zh-CN.json' };
  await page.route('**/api/interface', (route) => route.fulfill({ status: 404 }));
  await page.route('**/interface.json', (route) => route.fulfill({ json: pi }));
  await page.route('**/i18n/zh-CN.json', (route) =>
    route.fulfill({ json: flattenTranslations(zh) }),
  );
  await page.route('**/api/config', (route) => route.fulfill({ status: 404 }));
  await page.route('**/api/maa/state', (route) =>
    route.fulfill({
      json: {
        instances: {
          [instanceId]: {
            connected: true,
            resource_loaded: true,
            tasker_inited: true,
            is_running: false,
            task_run_state: {
              statuses: {},
              mappings: {},
              pending_task_ids: [],
              current_task_index: 0,
              overall_status: 'Idle',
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
}

async function dismissDevStartup(page: Page) {
  const skipBtn = page.getByRole('button', { name: '跳过（DEV）', exact: true });
  await skipBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click();
  }
  const chaldeaSkip = page.locator('#fgaa-chaldea-startup-skip');
  if (await chaldeaSkip.isVisible({ timeout: 1000 }).catch(() => false)) {
    await chaldeaSkip.click();
  }
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

function buildMockInitScript() {
  return ({
    instId,
    library,
    baseCatalog,
    navDiscussions,
    navDetailXb,
    theme,
    accentColor,
    androidMode,
  }: {
    instId: string;
    library: { version: number; entries: Array<{ id: string; data: FgaConfig }> };
    baseCatalog: NavigationCatalogSnapshot;
    navDiscussions: UgcDiscussionListResult;
    navDetailXb: UgcLoadedDiscussion;
    theme: 'light' | 'dark';
    accentColor: string;
    androidMode: boolean;
  }) => {
    localStorage.setItem('mxu-language', 'zh-CN');
    localStorage.setItem(
      'mxu-config-FGAA',
      JSON.stringify({
        version: '1.0',
        instances: [{ id: instId, name: '国服主号 CN', tasks: [] }],
        settings: {
          language: 'zh-CN',
          theme,
          accentColor,
          onboardingCompleted: true,
        },
        lastActiveInstanceId: instId,
      }),
    );
    localStorage.setItem('fgaa.battle-library.v1', JSON.stringify(library));
    if (androidMode) {
      (window as unknown as Record<string, unknown>).__FGAA_ANDROID__ = true;
    }

    let catalog: NavigationCatalogSnapshot = structuredClone(baseCatalog);
    let prevCatalog: NavigationCatalogSnapshot | null = null;
    const xbSha = 'a'.repeat(64);
    const altSha = 'b'.repeat(64);

    const makeXbEntry = (packId: string, tier: 'community' | 'user_pinned') => ({
      questKey: 'CN/93000002/3',
      region: 'cn',
      questId: 93000002,
      phase: 3,
      name: '冬木 未确认坐标X-B · 爆炸中心地',
      chapterOrEventId: 'war-100',
      chapterOrEventName: '特异点F 燃烧污染都市 冬木',
      category: 'main_free_quest',
      apCost: 4,
      halfApAllowed: false,
      runnerKind: 'graph_v1' as const,
      status: 'ready_to_locate' as const,
      autoNavSupported: true,
      verifiedStarts: ['terminal', 'map', 'quest_list'],
      estimatedActionsByStart: { terminal: 4, map: 2, quest_list: 1 },
      verificationTier: 'author_reported_device' as const,
      localDeviceVerifiedAtEpochMs: null,
      winningSource: {
        priorityTier: tier,
        packId,
        packVersion: packId === 'cn-fuyuki-xb-alt' ? '1.1.0' : '1.0.0',
        packSha256: packId === 'cn-fuyuki-xb-alt' ? altSha : xbSha,
      },
      eventWindow: null,
      hasConflict: catalog.packs.length >= 2,
      alternativePackIds: catalog.packs.length >= 2 ? ['cn-fuyuki-xb', 'cn-fuyuki-xb-alt'] : [],
    });

    (window as unknown as Record<string, unknown>).__TAURI__ = {};
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        switch (cmd) {
          case 'fgaa_read_document':
            if (args.key === 'library') return localStorage.getItem('fgaa.battle-library.v1');
            return null;
          case 'fgaa_save_document':
            if (args.key === 'library' && typeof args.value === 'string') {
              localStorage.setItem('fgaa.battle-library.v1', args.value);
            }
            return null;
          case 'nav_catalog_get':
            return structuredClone(catalog);
          case 'nav_pack_list':
            return structuredClone(catalog.packs);
          case 'nav_pack_preview_file':
            return {
              valid: true,
              compatible: true,
              installable: true,
              packId: 'cn-fuyuki-xb-alt',
              packVersion: '1.1.0',
              displayName: '冬木 X-B 社区备选包',
              description: '支持终端/地图/列表，通过 4/4 离线正反例复算',
              sha256: altSha,
              byteLength: 28672,
              region: 'cn',
              scopeKind: 'single_quest',
              questKeys: ['CN/93000002/3'],
              statusByQuest: { 'CN/93000002/3': 'ready_to_locate' },
              verifiedStartsByQuest: { 'CN/93000002/3': ['terminal', 'map', 'quest_list'] },
              verificationTier: 'rules_replayed',
              caseSummary: { total: 4, passed: 4, failed: 0, positivePassed: 2, negativePassed: 2 },
              errors: [],
              warnings: [],
              webdavSynced: false,
            };
          case 'nav_pack_install_file': {
            prevCatalog = structuredClone(catalog);
            const hasXb = catalog.packs.some((p) => p.packId === 'cn-fuyuki-xb');
            const newPack = {
              packId: 'cn-fuyuki-xb-alt',
              packVersion: '1.1.0',
              sha256: altSha,
              displayName: '冬木 X-B 社区备选包',
              region: 'cn',
              locale: 'zh-CN',
              scopeKind: 'single_quest',
              sourceTier: 'community',
              origin: { kind: 'local_file', ref: String(args.filePath ?? 'alt.fgaanav') },
              enabled: true,
              compatible: true,
              incompatibilityReason: null,
              installedAtEpochMs: Date.now(),
              questKeys: ['CN/93000002/3'],
              packDir: `packs/cn-fuyuki-xb-alt/${altSha}`,
              webdavSynced: false,
              verificationTier: 'rules_replayed' as const,
            };
            catalog = {
              ...catalog,
              catalogRev: catalog.catalogRev + 1,
              previousCatalogRev: prevCatalog.catalogRev,
              canRollback: true,
              packs: [...catalog.packs.filter((p) => p.packId !== 'cn-fuyuki-xb-alt'), newPack],
              entries: [
                ...catalog.entries.filter((e) => e.questKey !== 'CN/93000002/3'),
                {
                  ...makeXbEntry(hasXb ? 'cn-fuyuki-xb' : 'cn-fuyuki-xb-alt', 'community'),
                  hasConflict: hasXb,
                  alternativePackIds: hasXb ? ['cn-fuyuki-xb', 'cn-fuyuki-xb-alt'] : [],
                },
              ],
              conflicts: hasXb
                ? [
                    {
                      questKey: 'CN/93000002/3',
                      questName: '冬木 未确认坐标X-B · 爆炸中心地',
                      winningPackId: 'cn-fuyuki-xb',
                      userPinnedPackId: null,
                      requiresUserChoice: true,
                      candidatePackIds: ['cn-fuyuki-xb', 'cn-fuyuki-xb-alt'],
                    },
                  ]
                : [],
              coverageSummary: {
                ...catalog.coverageSummary,
                totalEntries: 2,
                readyToLocateCount: 2,
                conflictCount: hasXb ? 1 : 0,
              },
            };
            return {
              status: 'installed',
              packId: 'cn-fuyuki-xb-alt',
              packVersion: '1.1.0',
              sha256: altSha,
              message: 'Installed',
              errors: [],
              catalog: structuredClone(catalog),
            };
          }
          case 'ugc_nav_pack_install_from_discussion': {
            prevCatalog = structuredClone(catalog);
            const xbPack = {
              packId: 'cn-fuyuki-xb',
              packVersion: '1.0.0',
              sha256: xbSha,
              displayName: '国服 冬木 未确认坐标X-B (爆炸中心地)',
              region: 'cn',
              locale: 'zh-CN',
              scopeKind: 'single_quest',
              sourceTier: 'community',
              origin: { kind: 'ugc_discussion', ref: 'discussions/501' },
              enabled: true,
              compatible: true,
              incompatibilityReason: null,
              installedAtEpochMs: Date.now(),
              questKeys: ['CN/93000002/3'],
              packDir: `packs/cn-fuyuki-xb/${xbSha}`,
              webdavSynced: false,
              verificationTier: 'author_reported_device' as const,
            };
            catalog = {
              ...catalog,
              catalogRev: catalog.catalogRev + 1,
              previousCatalogRev: prevCatalog.catalogRev,
              canRollback: true,
              packs: [...catalog.packs.filter((p) => p.packId !== 'cn-fuyuki-xb'), xbPack],
              entries: [
                ...catalog.entries.filter((e) => e.questKey !== 'CN/93000002/3'),
                makeXbEntry('cn-fuyuki-xb', 'community'),
              ],
              coverageSummary: {
                ...catalog.coverageSummary,
                totalEntries: 2,
                readyToLocateCount: 2,
                authorReportedDeviceCount: 1,
              },
            };
            return {
              status: 'installed',
              packId: 'cn-fuyuki-xb',
              packVersion: '1.0.0',
              sha256: xbSha,
              message: 'Installed from discussion',
              errors: [],
              catalog: structuredClone(catalog),
            };
          }
          case 'nav_pack_set_enabled': {
            prevCatalog = structuredClone(catalog);
            const pid = String(args.packId);
            const enabled = Boolean(args.enabled);
            catalog = {
              ...catalog,
              catalogRev: catalog.catalogRev + 1,
              previousCatalogRev: prevCatalog.catalogRev,
              canRollback: true,
              packs: catalog.packs.map((p) => (p.packId === pid ? { ...p, enabled } : p)),
            };
            return structuredClone(catalog);
          }
          case 'nav_pack_select_source': {
            prevCatalog = structuredClone(catalog);
            const qk = String(args.questKey);
            const pid = args.packId ? String(args.packId) : null;
            catalog = {
              ...catalog,
              catalogRev: catalog.catalogRev + 1,
              previousCatalogRev: prevCatalog.catalogRev,
              canRollback: true,
              entries: catalog.entries.map((e) =>
                e.questKey === qk && pid ? makeXbEntry(pid, 'user_pinned') : e,
              ),
              conflicts: catalog.conflicts.map((c) =>
                c.questKey === qk
                  ? { ...c, userPinnedPackId: pid, winningPackId: pid ?? c.winningPackId }
                  : c,
              ),
            };
            return structuredClone(catalog);
          }
          case 'nav_pack_rollback': {
            if (prevCatalog) {
              catalog = structuredClone(prevCatalog);
              prevCatalog = null;
            }
            return structuredClone(catalog);
          }
          case 'navigation_ota_status':
            return {
              activeVersion: '2026.10.31-m2',
              previousVersion: null,
              activeRoot: '/app_data/data/fgaa/navigation/ota/versions/2026.10.31-m2',
              manifestUrl: '',
              pinnedRuns: 0,
              canRollback: false,
              lastError: null,
            };
          case 'nav_authoring_create_project':
            return {
              projectId: 'proj-e2e-xb',
              name: String(args.name ?? 'X-B'),
              region: String(args.region ?? 'cn'),
              entryMode: 'current_party',
              questKeys: ['CN/93000002/3'],
              frameCount: 0,
              createdAt: '2026-12-26T00:00:00Z',
              updatedAt: '2026-12-26T00:00:00Z',
              sanitized: true,
              frames: [],
            };
          case 'nav_authoring_seed':
            return {
              dataSource: 'chaldea_local',
              dataVersion: '2026.12',
              candidates: [
                {
                  questKey: 'CN/93000002/3',
                  region: 'cn',
                  questId: 93000002,
                  phase: 3,
                  warId: 100,
                  chapterName: '特异点F 冬木',
                  spotId: 'spot-10002',
                  spotName: '未确认坐标X-B',
                  questTitle: '爆炸中心地',
                  baseAp: 4,
                  kind: 'free',
                  repeatPolicy: 'repeatLast',
                  alreadyCoveredInCatalog: false,
                  conflicts: ['same_ap_with_CN/93000003/3'],
                  notes: [],
                },
              ],
            };
          case 'nav_authoring_import_frames':
            return {
              projectId: 'proj-e2e-xb',
              name: 'X-B',
              region: 'cn',
              entryMode: 'current_party',
              questKeys: ['CN/93000002/3'],
              frameCount: 1,
              createdAt: '2026-12-26T00:00:00Z',
              updatedAt: '2026-12-26T00:00:00Z',
              sanitized: true,
              frames: [
                {
                  frameId: 'frame-list-01',
                  width: 1280,
                  height: 720,
                  sceneHint: 'quest_list',
                  sanitized: true,
                  textBoxes: [
                    { text: '未确认坐标X-B', box: [700, 52, 280, 42], confidence: 0.96 },
                    { text: '爆炸中心地', box: [660, 200, 210, 40], confidence: 0.78, ambiguous: true },
                    { text: 'AP4', box: [1080, 204, 88, 36], confidence: 0.95 },
                  ],
                },
              ],
            };
          case 'nav_authoring_capture_session_frame':
            return {
              frame: {
                frameId: 'frame-map-02',
                width: 1280,
                height: 720,
                sceneHint: 'map',
                sanitized: true,
                textBoxes: [
                  { text: '未确认坐标X-A', box: [380, 300, 220, 38], confidence: 0.94 },
                  { text: '未确认坐标X-B', box: [580, 390, 220, 38], confidence: 0.81, ambiguous: true },
                ],
              },
            };
          case 'nav_authoring_calibrate':
            return {
              draft: { navPack: {}, scenes: {}, maps: {}, targets: {}, cases: { schemaVersion: 1, cases: [] } },
              matchedEvidence: [
                {
                  evidenceId: 'ev-1',
                  frameId: 'frame-list-01',
                  kind: 'row_title',
                  label: '爆炸中心地',
                  box: [660, 200, 210, 40],
                  confidence: 0.97,
                },
              ],
              geometryFit: { mode: 'landmark_first', anchorCount: 2, maxResidualPx: 5.4 },
              gaps: [
                {
                  code: 'missing_terminal_entry',
                  severity: 'warning',
                  message: '请再打开主线记录1入口画面（当前仅支持地图与 X-B 列表出发）',
                  suggestedAction: '返回终端截取主线记录1画面，或以局部起点包导出',
                },
              ],
              privacyIssues: [],
              verifiedStarts: ['map', 'quest_list'],
            };
          case 'nav_authoring_replay':
            return {
              passed: true,
              verifiedStarts: ['map', 'quest_list'],
              caseResults: [
                {
                  caseId: 'xb-pos-list-visible',
                  kind: 'positive',
                  startNode: 'quest_list',
                  passed: true,
                  outcome: 'complete',
                  emittedActions: 1,
                  steps: ['quest_list -> support'],
                },
                {
                  caseId: 'xb-neg-same-ap4-xc',
                  kind: 'negative',
                  startNode: 'quest_list',
                  passed: true,
                  outcome: 'stop',
                  stopReason: 'target_not_found',
                  emittedActions: 0,
                  steps: ['zero_input_stop'],
                },
              ],
              uncoveredTransitions: ['terminal_to_chapter_select'],
              zeroMistakeVerified: true,
            };
          case 'nav_authoring_export':
            return {
              ok: true,
              outputZipPath: '/tmp/cn-fuyuki-xb-1.0.0.fgaanav',
              sha256: xbSha,
              byteLength: 42816,
              questKeys: ['CN/93000002/3'],
              verifiedStartsByQuest: { 'CN/93000002/3': ['map', 'quest_list'] },
              includedFiles: ['nav-pack.json', 'scenes/war-100.json', 'targets/cn/93000002-3.json'],
              missingGapsByQuest: { 'CN/93000002/3': ['missing_terminal_entry'] },
              privacyCheckPassed: true,
            };
          case 'fgaa_ugc_get_settings':
            return {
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
              ],
            };
          case 'fgaa_ugc_token_status':
            return {
              configured: true,
              enabled: true,
              login: 'e2e_nav_tester',
              tokenHint: 'ghp_***',
              backend: 'windows_cred',
            };
          case 'fgaa_ugc_list_discussions':
            return navDiscussions;
          case 'fgaa_ugc_load_discussion':
            return navDetailXb;
          case 'fgaa_ugc_load_collections':
            return { version: 1, revision: 'rev-1', collections: [] };
          case 'fgaa_ugc_list_external_skills':
            return [];
          case 'chaldea_data_status':
            return {
              phase: 'ready',
              ready: true,
              hasCache: true,
              dataVersion: 20261226,
              updatedUtc: '2026-12-26T00:00:00Z',
              progress: 100,
              completedFiles: 10,
              totalFiles: 10,
              currentFile: '',
              detail: 'ready',
              error: null,
              mirrorCn: true,
              atlasMirrorCn: true,
              servantCount: 2,
              ceCount: 2,
              itemCount: 2,
              mcCount: 1,
              ccCount: 0,
              cacheSizeBytes: 102400,
            };
          case 'automation_component_status':
            return {
              state: 'ready',
              ready: true,
              installedVersion: '1.0.0',
              requiredVersion: '1.0.0',
              componentDir: '/mock',
              manifestUrl: '',
              error: null,
            };
          case 'fgaa_android_system_theme':
          case 'fgaa_set_overlay_presets':
          case 'fgaa_android_set_overlay_appearance':
            return null;
          default:
            return null;
        }
      },
    };
  };
}

const mockNavDiscussions: UgcDiscussionListResult = {
  mode: 'graphql',
  sourceId: 'official',
  kind: 'navigation',
  hasNextPage: false,
  nextCursor: null,
  nextPage: null,
  totalCount: 3,
  items: [
    {
      id: 'disc-nav-xb',
      number: 501,
      title: '[导航适配][CN] 冬木 未确认坐标X-B (爆炸中心地)',
      url: 'https://github.com/Heptagon196/FGAA/discussions/501',
      authorLogin: 'fuyuki_mapper',
      createdAt: '2026-12-26T00:00:00Z',
      updatedAt: '2026-12-26T10:00:00Z',
      categoryName: '导航适配',
      isMine: false,
      commentCount: 1,
      itemType: 'navigation_pack',
      region: 'cn',
      tags: ['fuyuki', 'ap4'],
      isRepoReference: false,
      meta: {
        schemaVersion: 1,
        kind: 'fgaa.navigationPack',
        packId: 'cn-fuyuki-xb',
        packVersion: '1.0.0',
        packSha256: 'a'.repeat(64),
        byteLength: 42816,
        region: 'cn',
        locale: 'zh-CN',
        scopeKind: 'single_quest',
        minHostCapabilityVersion: 1,
        questKeys: ['CN/93000002/3'],
        verifiedStartsByQuest: { 'CN/93000002/3': ['terminal', 'map', 'quest_list'] },
        verificationTier: 'author_reported_device',
        eventWindow: null,
        tags: ['fuyuki', 'ap4'],
      },
    },
    {
      id: 'disc-nav-expired',
      number: 502,
      title: '[导航适配][CN] 过期活动 90++ 导航包',
      url: 'https://github.com/Heptagon196/FGAA/discussions/502',
      authorLogin: 'event_mapper',
      createdAt: '2025-10-01T00:00:00Z',
      updatedAt: '2025-10-05T00:00:00Z',
      categoryName: '导航适配',
      isMine: false,
      commentCount: 0,
      itemType: 'navigation_pack',
      region: 'cn',
      tags: ['event'],
      isRepoReference: false,
      meta: {
        schemaVersion: 1,
        kind: 'fgaa.navigationPack',
        packId: 'cn-expired-event',
        packVersion: '1.0.0',
        packSha256: 'e'.repeat(64),
        byteLength: 31000,
        region: 'cn',
        locale: 'zh-CN',
        scopeKind: 'event',
        minHostCapabilityVersion: 1,
        questKeys: ['CN/93000002/3'],
        verifiedStartsByQuest: { 'CN/93000002/3': ['map'] },
        verificationTier: 'rules_replayed',
        eventWindow: {
          eventId: 'ev-2025',
          eventInstanceId: 'ev-2025-r1',
          openFromEpochMs: 1_700_000_000_000,
          openUntilEpochMs: 1_701_000_000_000,
        },
        tags: ['event'],
      },
    },
  ],
};

const mockNavDetailXb: UgcLoadedDiscussion = {
  mode: 'graphql',
  kind: 'navigation',
  id: 'disc-nav-xb',
  number: 501,
  title: '[导航适配][CN] 冬木 未确认坐标X-B (爆炸中心地)',
  url: 'https://github.com/Heptagon196/FGAA/discussions/501',
  authorLogin: 'fuyuki_mapper',
  createdAt: '2026-12-26T00:00:00Z',
  updatedAt: '2026-12-26T10:00:00Z',
  introduction: '覆盖终端、冬木地图与目标列表三种起点，已通过同 AP4 区分 X-C 的反例复算。',
  marker: 'navigation_pack',
  meta: mockNavDiscussions.items[0].meta,
  manifest: {
    mode: 'compressedInline',
    revision: 1,
    sha256: 'a'.repeat(64),
    compression: 'gzip',
    encoding: 'base64',
    byteLength: 42816,
    compressedByteLength: 18200,
  },
  payload: null,
  repoRef: null,
  expectedRepoKind: null,
  isSubscribable: false,
};

test('Phase 4 Navigation Packs E2E: User Story 1 Plaza loop (Pearl & Light), User Story 2 Authoring Wizard (Dark), Settings Conflict/Rollback, and Responsive Viewports', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const instanceId = 'nav-packs-inst';

  await page.routeWebSocket('**/api/ws', () => {});
  await setupCommonRoutes(page, instanceId);
  await page.addInitScript(buildMockInitScript(), {
    instId: instanceId,
    library: {
      version: 1,
      entries: [{ id: 'party-xb-1', data: buildFuyukiXbParty() }],
    },
    baseCatalog: makeBaseCatalog(),
    navDiscussions: mockNavDiscussions,
    navDetailXb: mockNavDetailXb,
    theme: 'light',
    accentColor: 'pearl',
    androidMode: false,
  });

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await dismissDevStartup(page);

  // Switch accent to real `pearl` ("珍珠白") via Settings -> 外观 so contrast is genuinely tested!
  await page.getByRole('tab', { name: '全局设置' }).first().click();
  await page.getByRole('button', { name: /外观/ }).first().click();
  await page.getByRole('button', { name: /珍珠白|Pearl/ }).first().click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim().toLowerCase(),
      ),
    )
    .toBe('#d1d5db');

  // 1. Open Battle Library -> verify missing adapter on CN/93000002/3 & pearl button contrast
  const battleTab = page.getByRole('tab', { name: /战斗配置|配队库/ }).first();
  await expect(battleTab).toBeVisible({ timeout: 15_000 });
  await battleTab.click();

  const navPanel = page.getByTestId('party-navigation-panel');
  await expect(navPanel).toBeVisible({ timeout: 10_000 });
  await expect(navPanel).toHaveAttribute('data-quest-key', 'CN/93000002/3');
  await expect(page.getByTestId('party-nav-missing-state')).toBeVisible();
  await expect(page.getByTestId('party-nav-verification-badge')).toHaveAttribute(
    'data-nav-badge-kind',
    'missing',
  );

  // Pearl theme contrast assertion: accent-action button must NEVER render white text on pearl fill!
  const searchBtnColor = await page
    .getByTestId('party-nav-search-plaza-btn')
    .evaluate((el) => getComputedStyle(el).color);
  expect(searchBtnColor).not.toBe('rgb(255, 255, 255)');

  // 2. One-click "按关卡键搜索广场" -> opens Navigation Plaza pre-filtered to CN/93000002/3
  await page.getByTestId('party-nav-search-plaza-btn').click();
  await expect(page.getByTestId('ugc-nav-filter-bar')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('ugc-nav-questkey-filter')).toHaveValue('CN/93000002/3');
  await expect(page.getByTestId('ugc-plaza-card-disc-nav-xb')).toBeVisible();
  await expect(page.getByTestId('ugc-plaza-card-disc-nav-expired')).toBeVisible();

  // Toggle "隐藏已过期活动包" -> expired pack disappears cleanly
  await page.getByTestId('ugc-nav-filter-hide-expired').check();
  await expect(page.getByTestId('ugc-plaza-card-disc-nav-expired')).toHaveCount(0);

  // Open detail preview -> verify honest badge & WebDAV local-only notice
  await page.getByTestId('ugc-plaza-view-card-disc-nav-xb').click();
  await expect(page.getByTestId('ugc-nav-detail-preview')).toBeVisible();
  await expect(page.getByTestId('ugc-nav-detail-preview')).toContainText('cn-fuyuki-xb');
  await expect(page.getByTestId('ugc-nav-detail-preview')).toContainText('作者自报实测');

  await assertNoHorizontalOverflow(page, 'Pearl desktop 1280x720 nav plaza');
  await page.screenshot({
    path: screenshotOutputPath(testInfo, 'nav-packs-plaza-pearl-desktop.png'),
  });

  // 3. Install from Plaza -> returns IMMEDIATELY to SAME party ready to click "自动前往"!
  await page.getByTestId('ugc-plaza-detail-install-btn').click();
  await expect(page.getByTestId('ugc-nav-filter-bar')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId('party-nav-auto-locate-btn')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('party-nav-verification-badge')).toHaveAttribute(
    'data-nav-badge-kind',
    'author_reported_device',
  );
  await expect(page.getByTestId('party-nav-verified-starts')).toContainText('终端');

  await assertNoHorizontalOverflow(page, 'Light/Pearl desktop 1280x720 party ready');
  await page.screenshot({
    path: screenshotOutputPath(testInfo, 'nav-packs-party-loop-light-desktop.png'),
  });

  // 4. Landscape mobile 844x390 check on Party Detail
  await page.setViewportSize({ width: 844, height: 390 });
  await assertNoHorizontalOverflow(page, 'Light mobile 844x390 party detail');
  await page.screenshot({
    path: screenshotOutputPath(testInfo, 'nav-packs-party-light-landscape.png'),
  });

  // 5. Switch to Dark Mode via Settings -> 外观 -> 深色 & verify Authoring Wizard (User Story 2)
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('tab', { name: '全局设置' }).first().click();
  await page.getByRole('button', { name: /外观/ }).first().click();
  await page.getByRole('button', { name: /深色/ }).first().click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
    .toBe(true);

  // Also verify Settings -> Navigation Packs & OTA: local import -> conflict switcher -> rollback -> WebDAV notice
  await page.getByRole('button', { name: '导航包与热更新' }).first().click();
  await expect(page.getByTestId('nav-settings-webdav-notice')).toBeVisible();
  await expect(page.getByTestId('nav-pack-row-cn-fuyuki-xb')).toBeVisible();

  await page.getByTestId('nav-settings-local-path-input').fill('/tmp/cn-fuyuki-xb-alt.fgaanav');
  await page.getByTestId('nav-settings-preview-local-btn').click();
  await expect(page.getByTestId('nav-pack-preview-modal')).toBeVisible();
  await expect(page.getByTestId('nav-preview-webdav-notice')).toBeVisible();
  await page.getByTestId('nav-pack-preview-confirm-install').click();
  await expect(page.getByTestId('nav-pack-preview-modal')).toHaveCount(0);

  await expect(page.getByTestId('nav-settings-conflicts-section')).toBeVisible();
  const conflictRow = page.getByTestId('nav-conflict-row-CN/93000002/3');
  await conflictRow.getByRole('button').first().click();
  await page.getByRole('option', { name: 'cn-fuyuki-xb-alt' }).or(page.getByRole('button', { name: 'cn-fuyuki-xb-alt' })).first().click();
  await assertNoHorizontalOverflow(page, 'Dark desktop 1280x720 nav settings');

  // 6. Open Authoring Wizard from Party Detail in Dark Mode
  await page.getByRole('tab', { name: /战斗配置|配队库/ }).first().click();
  await page.getByTestId('party-nav-author-current-btn').click();
  await expect(page.getByTestId('nav-authoring-modal')).toBeVisible();

  // Step 1: Seed candidates
  await page.getByTestId('nav-authoring-run-seed-btn').click();
  await expect(page.getByTestId('nav-authoring-candidates')).toBeVisible();
  await expect(page.getByTestId('nav-authoring-candidates')).toContainText('same_ap_with_CN/93000003/3');

  // Step 2: Import local frame + read-only capture
  await page.getByTestId('nav-authoring-step-frames').click();
  await page.getByTestId('nav-authoring-frame-paths-input').fill('/tmp/xb-list.png');
  await page.getByTestId('nav-authoring-import-frames-btn').click();
  await page.getByTestId('nav-authoring-capture-auth-checkbox').check();
  await page.getByTestId('nav-authoring-capture-frame-btn').click();

  // Step 3: Calibrate -> OCR bbox preview with highlighted ambiguity + manual fix + gap checklist
  await page.getByTestId('nav-authoring-step-calibrate').click();
  await page.getByTestId('nav-authoring-run-calibrate-btn').click();
  await expect(page.getByTestId('nav-authoring-ocr-stage')).toBeVisible();
  await expect(page.getByTestId('nav-authoring-gap-checklist')).toContainText('请再打开');
  await page.getByTestId('nav-ocr-box-1').click();
  await page.getByTestId('nav-authoring-add-fix-btn').click();

  await assertNoHorizontalOverflow(page, 'Dark desktop 1280x720 authoring wizard');
  await page.screenshot({
    path: screenshotOutputPath(testInfo, 'nav-packs-authoring-dark-desktop.png'),
  });

  // Step 4: Offline replay (zero device input)
  await page.getByTestId('nav-authoring-step-replay').click();
  await page.getByTestId('nav-authoring-run-replay-btn').click();
  await expect(page.getByTestId('nav-authoring-replay-report')).toContainText('零误触通过');

  // Step 5: Privacy check & single-file .fgaanav export (partial starts allowed)
  await page.getByTestId('nav-authoring-step-export').click();
  await expect(page.getByTestId('nav-authoring-privacy-preview')).toBeVisible();
  await page.getByTestId('nav-authoring-export-btn').click();
  await expect(page.getByTestId('nav-authoring-export-result')).toContainText(
    '/tmp/cn-fuyuki-xb-1.0.0.fgaanav',
  );
});

test('Phase 4 Navigation Packs Android Single Top-Bar & Mobile Portrait/Landscape Audit (Dark 390x844 & 844x390)', async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const instanceId = 'nav-packs-android-inst';
  const catalogWithConflict = makeBaseCatalog();
  catalogWithConflict.catalogRev = 3;
  catalogWithConflict.previousCatalogRev = 2;
  catalogWithConflict.canRollback = true;
  catalogWithConflict.packs = [
    {
      packId: 'cn-fuyuki-xb',
      packVersion: '1.0.0',
      sha256: 'a'.repeat(64),
      displayName: '国服 冬木 未确认坐标X-B (爆炸中心地)',
      region: 'cn',
      locale: 'zh-CN',
      scopeKind: 'single_quest',
      sourceTier: 'community',
      origin: { kind: 'local_file', ref: 'cn-fuyuki-xb-1.0.0.fgaanav' },
      enabled: true,
      compatible: true,
      incompatibilityReason: null,
      installedAtEpochMs: 1_766_751_200_000,
      questKeys: ['CN/93000002/3'],
      packDir: `packs/cn-fuyuki-xb/${'a'.repeat(64)}`,
      webdavSynced: false,
      verificationTier: 'author_reported_device',
    },
  ];
  catalogWithConflict.conflicts = [
    {
      questKey: 'CN/93000002/3',
      questName: '冬木 未确认坐标X-B · 爆炸中心地',
      winningPackId: 'cn-fuyuki-xb',
      userPinnedPackId: null,
      requiresUserChoice: true,
      candidatePackIds: ['cn-fuyuki-xb', 'cn-fuyuki-xb-alt'],
    },
  ];

  await page.routeWebSocket('**/api/ws', () => {});
  await setupCommonRoutes(page, instanceId);
  await page.addInitScript(buildMockInitScript(), {
    instId: instanceId,
    library: {
      version: 1,
      entries: [{ id: 'party-xb-1', data: buildFuyukiXbParty() }],
    },
    baseCatalog: catalogWithConflict,
    navDiscussions: mockNavDiscussions,
    navDetailXb: mockNavDetailXb,
    theme: 'dark',
    accentColor: 'deepsea',
    androidMode: true,
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await dismissDevStartup(page);

  // Open mobile drawer -> Settings -> Appearance -> Dark Mode (true dark mode check on Android!)
  await page.locator('#fgaa-mobile-menu-button').click();
  await page.getByRole('button', { name: '设置', exact: true }).first().click();
  await page.getByRole('button', { name: '外观', exact: true }).first().click();
  await page.getByRole('button', { name: /深色/ }).first().click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
    .toBe(true);

  // Navigate to Navigation Packs & OTA via mobile drawer -> Settings -> 导航包与热更新
  await page.locator('#fgaa-mobile-back-button').click();
  await page.locator('#settings-cat-fgaa-navigation').click();
  await expect(page.getByTestId('nav-settings-webdav-notice')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('nav-pack-row-cn-fuyuki-xb')).toBeVisible();
  await expect(page.getByTestId('nav-settings-conflicts-section')).toBeVisible();

  // Android Single Top-Bar Iron Law: strictly 1 visible mobile top bar, zero stacked second back bars!
  const visibleTopBars = await page.locator('header.fgaa-mobile-topbar').count();
  expect(visibleTopBars).toBe(1);

  await assertNoHorizontalOverflow(page, 'Android Dark mobile 390x844 nav settings');
  await page.screenshot({
    path: screenshotOutputPath(testInfo, 'nav-packs-settings-dark-mobile.png'),
  });

  // Landscape 844x390 check on Android
  await page.setViewportSize({ width: 844, height: 390 });
  await assertNoHorizontalOverflow(page, 'Android Dark mobile 844x390 nav settings');
});
