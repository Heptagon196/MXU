import { test, expect, type Page } from '@playwright/test';
import { createFgaInterface } from '../src/fgaa/taskInterface';
import { emptyFormation } from '../src/fgaa/formation';
import {
  CONDITIONAL_BATTLE_VERSION,
  type ConditionalBattlePlan,
} from '../src/fgaa/conditionalBattle';
import {
  emptyPartyEditorConfig,
  partyEditorConfigKey,
} from '../src/fgaa/partyEditorConfig';
import { computeUgcPlanFingerprint } from '../src/fgaa/ugc/verificationEngine';
import type { FgaConfig } from '../src/fgaa/battleLibrary';
import type { ProfileAccountSnapshot } from '../src/fgaa/ai/accountSnapshot';
import type {
  RunBreakdownRecord,
  SupportLiquidityDrawRecord,
  SupportLiquidityProfile,
} from '../src/fgaa/telemetry/types';
import type {
  UgcDiscussionListResult,
  UgcLoadedDiscussion,
  UgcVerificationMeta,
} from '../src/fgaa/ugc/types';
import zh from '../src/i18n/locales/fgaa-zh-CN';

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

function buildConditionalTamperedParty(): FgaConfig {
  const formation = emptyFormation();
  formation.slots[0].svtId = 105600;
  formation.slots[0].lv = 90;
  formation.slots[0].tdLv = 2;
  formation.slots[0].skillLvs = [10, 10, 10];
  formation.slots[1].svtId = 504500;
  formation.slots[1].lv = 90;
  formation.slots[1].skillLvs = [10, 10, 10];
  formation.slots[2].svtId = 504500;
  formation.slots[2].lv = 90;
  formation.slots[2].skillLvs = [10, 10, 10];
  formation.mysticCode = { id: 1, level: 10 };

  // Requires >= 2 face cards of slot-1 on T1, else pauses (true 0.90 pass rate ~56.6%!).
  const conditionalBattle: ConditionalBattlePlan = {
    version: CONDITIONAL_BATTLE_VERSION,
    turns: [
      {
        id: 'w1-t1-tampered',
        wave: 1,
        turn: 1,
        actions: [
          {
            id: 'pick-w1-slot1-two',
            type: 'pickCards',
            onUnknown: { policy: 'pause' },
            rules: [
              {
                id: 'rule-slot1-two',
                label: '主手至少两张卡',
                when: {
                  kind: 'atomic',
                  subject: 'command_cards',
                  attribute: 'usable',
                  member: { kind: 'instance', instanceId: 'slot-1' },
                  op: 'gte',
                  value: 2,
                },
                pick: {
                  slots: [
                    { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' } },
                    { kind: 'face', member: { kind: 'instance', instanceId: 'slot-1' } },
                    { kind: 'auto' },
                  ],
                  preferences: ['left_to_right'],
                },
                onUnmatched: 'fallthrough',
              },
            ],
            defaultPick: {
              kind: 'pause',
              reason: 'insufficient_slot1_cards',
            },
          },
        ],
      },
    ],
  };

  const partyEditor = emptyPartyEditorConfig(formation.supportSlot);
  partyEditor.conditionalBattle = conditionalBattle;

  return {
    autoskill_name: '虚报 100% 云配队（实际 ~57%）',
    autoskill_cmd: 'a1,b2,c3,4',
    autoskill_notes: '声称 100% 稳定 3T，实则赌发牌',
    battle_config_server: 'Cn',
    support_friend_names_list: [],
    fgaa_chaldea: {
      version: 1,
      region: 'cn',
      dataVersion: 20261220,
      quest: { id: 9409901, phase: 3 },
      formation,
    },
    [partyEditorConfigKey]: partyEditor,
  };
}

function buildHonestReadyParty(name: string): FgaConfig {
  const formation = emptyFormation();
  formation.slots[0].svtId = 105600;
  formation.slots[0].ceId = 940010;
  formation.slots[0].lv = 90;
  formation.slots[0].tdLv = 2;
  formation.slots[0].skillLvs = [10, 10, 10];
  formation.slots[1].svtId = 504500;
  formation.slots[1].ceId = 940500;
  formation.slots[1].lv = 90;
  formation.slots[1].skillLvs = [10, 10, 10];
  formation.slots[2].svtId = 504500;
  formation.slots[2].ceId = 940500;
  formation.slots[2].lv = 90;
  formation.slots[2].skillLvs = [10, 10, 10];
  formation.mysticCode = { id: 1, level: 10 };

  return {
    autoskill_name: name,
    autoskill_cmd: 'a1,b2,c3,4,#,5,#,6',
    autoskill_notes: '稳定 0.90 3T',
    battle_config_server: 'Cn',
    support_friend_names_list: [],
    fgaa_chaldea: {
      version: 1,
      region: 'cn',
      dataVersion: 20261220,
      quest: { id: 9409901, phase: 3 },
      formation,
    },
  };
}

function buildSeedAccountSnapshot(instanceId: string): ProfileAccountSnapshot {
  return {
    profileId: instanceId,
    region: 'CN',
    version: 3,
    updatedAt: '2026-12-26T00:00:00.000Z',
    inventory: {
      secret_box_inventory_marker: {
        itemId: 'secret_box_inventory_marker',
        name: 'PRIVATE_INVENTORY_TOKEN_DO_NOT_UPLOAD',
        category: 'material',
        quantity: 999,
        coverage: 'confirmed',
        meta: {
          source: 'chaldea_import',
          observedAt: '2026-12-26T00:00:00.000Z',
          confidence: 1,
        },
      },
    },
    servants: {
      'box-secret-svt-105600': {
        instanceId: 'box-secret-svt-105600',
        servantId: 105600,
        name: '剑美杜莎',
        level: 90,
        ascension: 4,
        npLevel: 2,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        fouAtk: 1000,
        fouHp: 1000,
        meta: {
          source: 'chaldea_import',
          observedAt: '2026-12-26T00:00:00.000Z',
          confidence: 1,
        },
      },
      'box-secret-svt-504500-1': {
        instanceId: 'box-secret-svt-504500-1',
        servantId: 504500,
        name: '阿尔托莉雅·Caster',
        level: 90,
        ascension: 4,
        npLevel: 1,
        skills: [10, 10, 10],
        appendSkills: [0, 10, 0, 0, 0],
        fouAtk: 1000,
        fouHp: 1000,
        meta: {
          source: 'chaldea_import',
          observedAt: '2026-12-26T00:00:00.000Z',
          confidence: 1,
        },
      },
      'box-secret-svt-504500-2': {
        instanceId: 'box-secret-svt-504500-2',
        servantId: 504500,
        name: '阿尔托莉雅·Caster (2)',
        level: 90,
        ascension: 4,
        npLevel: 1,
        skills: [10, 10, 10],
        appendSkills: [0, 0, 0, 0, 0],
        fouAtk: 1000,
        fouHp: 1000,
        meta: {
          source: 'chaldea_import',
          observedAt: '2026-12-26T00:00:00.000Z',
          confidence: 1,
        },
      },
    },
    craftEssences: {
      'ce-940010': {
        instanceId: 'ce-940010',
        ceId: 940010,
        name: '满破黑杯',
        level: 100,
        mlb: true,
        count: 1,
        meta: {
          source: 'chaldea_import',
          observedAt: '2026-12-26T00:00:00.000Z',
          confidence: 1,
        },
      },
      'ce-940500': {
        instanceId: 'ce-940500',
        ceId: 940500,
        name: '活动礼装',
        level: 20,
        mlb: true,
        count: 3,
        meta: {
          source: 'chaldea_import',
          observedAt: '2026-12-26T00:00:00.000Z',
          confidence: 1,
        },
      },
    },
    mysticCodes: {},
    classBoards: {},
    grandClassBoards: {},
    questUnlocks: {},
    coverageByDomain: {
      inventory: { state: 'confirmed' },
      servants_skill_list: { state: 'confirmed' },
      servants_detail: { state: 'confirmed' },
      class_boards: { state: 'unscanned' },
      grand_boards: { state: 'unscanned' },
      craft_essences: { state: 'confirmed' },
      mystic_codes: { state: 'unscanned' },
    },
    reviewQueue: [],
  };
}

function buildSeedLiquidity(instanceId: string, nowMs: number): SupportLiquidityProfile {
  const recentDraws: SupportLiquidityDrawRecord[] = [];
  for (let i = 0; i < 20; i += 1) {
    recentDraws.push({
      observedAt: nowMs - (20 - i) * 3_600_000,
      drawKind: 'independent_draw',
      matchedBucketKeys: [`b-${i}`],
      rows:
        i < 16
          ? [
              {
                servantId: 504500,
                formId: '0',
                ceId: 940500,
                ceMlb: true,
                npBucket: 2,
                skill10Mask: 7,
                append2Ten: true,
                classBoardBucket: 0,
                grandBoardBucket: null,
              },
            ]
          : [],
    });
  }
  return {
    schemaVersion: 1,
    updatedAt: nowMs,
    pools: {
      [`CN::${instanceId}::ALL`]: {
        classTab: 'ALL',
        totalIndependentDraws: 20,
        totalCachedReuses: 10,
        forcedResetCount: 0,
        recentEwmaDraws: 20,
        lastEwmaUpdatedAt: nowMs,
        lastListSnapshotDigest: 'dig-latest',
        lastTopRowDigests: ['r1'],
        currentReuseStreak: 2,
        completedReuseStreaks: 4,
        avgReuseStreak: 2.0,
        avgScanDurationMs: 4000,
        recentDraws,
        buckets: {},
      },
      'CN::default::ALL': {
        classTab: 'ALL',
        totalIndependentDraws: 20,
        totalCachedReuses: 10,
        forcedResetCount: 0,
        recentEwmaDraws: 20,
        lastEwmaUpdatedAt: nowMs,
        lastListSnapshotDigest: 'dig-latest',
        lastTopRowDigests: ['r1'],
        currentReuseStreak: 2,
        completedReuseStreaks: 4,
        avgReuseStreak: 2.0,
        avgScanDurationMs: 4000,
        recentDraws,
        buckets: {},
      },
    },
  };
}

function buildSeedTelemetryRuns(instanceId: string, nowMs: number): RunBreakdownRecord[] {
  return Array.from({ length: 5 }, (_, idx) => ({
    schemaVersion: 1,
    runId: `secret-run-id-${idx}`,
    profileId: instanceId,
    server: 'CN',
    deviceClass: 'windows_emu',
    questId: '9409901',
    planId: 'local-party-1',
    planFingerprint: 'fp-local-1',
    startedAt: nowMs - (10 - idx) * 60_000,
    outcome: 'completed',
    contaminated: false,
    turnsActual: 3,
    turnsPlanned: 3,
    supportRefreshCount: 0,
    supportScrollCount: 1,
    phasesMs: {
      navigation: 0,
      supportSearch: 6_000,
      skillPhase: 24_000,
      attackAndNp: 52_000,
      followupExtra: 0,
      settlement: 18_000,
    },
  }));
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

test('P4-6a Verifiable UGC: tampered Mismatch detection, local Box-first sort (0 upload), Option A Publish Gate, and Light/Dark desktop+mobile visual checks', async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const instanceId = 'verifiable-ugc-inst';
  const nowMs = Date.now();

  const tamperedConfig = buildConditionalTamperedParty();
  const tamperedFingerprint = computeUgcPlanFingerprint(tamperedConfig);
  const tamperedVerification: UgcVerificationMeta = {
    schemaVersion: 1,
    chaldeaDataVersion: '20261220',
    capabilityVersion: 'fgaa-cond-v1',
    simulationProof: {
      profile: 'fast_0.9',
      sampleCount: 256,
      // Tampered from true ~0.57 -> 1.00!
      passRate: 1.0,
      execSafePassRate: 1.0,
      assumedRequirements: {
        classBoardMin: {},
        grandBoardMin: 0,
        usesCritLuck: false,
        requiresOrderChange: false,
      },
      planFingerprint: tamperedFingerprint,
      proofDigest: `sha256:${'f'.repeat(64)}`,
    },
    telemetrySummary: {
      runsCompleted: 12,
      actual3TRate: 0.99,
      medianDurationSec: 95,
      avgSupportRefreshes: 0.2,
      deviceClass: 'windows_emu',
      server: 'CN',
    },
  };

  const readyConfig = buildHonestReadyParty('剑美杜莎 0缺项高稳 3T');
  const readyFingerprint = computeUgcPlanFingerprint(readyConfig);
  const readyVerification: UgcVerificationMeta = {
    schemaVersion: 1,
    chaldeaDataVersion: '20261220',
    capabilityVersion: 'fgaa-cond-v1',
    simulationProof: {
      profile: 'fast_0.9',
      sampleCount: 256,
      passRate: 0.996,
      execSafePassRate: 0.996,
      assumedRequirements: {
        classBoardMin: {},
        grandBoardMin: 0,
        usesCritLuck: false,
        requiresOrderChange: false,
      },
      planFingerprint: readyFingerprint,
      proofDigest: `sha256:${'a'.repeat(64)}`,
    },
    telemetrySummary: {
      runsCompleted: 142,
      actual3TRate: 0.993,
      medianDurationSec: 102,
      avgSupportRefreshes: 0.3,
      deviceClass: 'windows_emu',
      server: 'CN',
    },
  };

  const missingCoreVerification: UgcVerificationMeta = {
    schemaVersion: 1,
    chaldeaDataVersion: '20261220',
    capabilityVersion: 'fgaa-cond-v1',
    simulationProof: {
      profile: 'standard_0.9',
      sampleCount: 1000,
      passRate: 0.99,
      execSafePassRate: 0.99,
      assumedRequirements: {
        classBoardMin: {},
        grandBoardMin: 0,
        usesCritLuck: false,
        requiresOrderChange: false,
      },
      planFingerprint: `sha256:${'c'.repeat(64)}`,
      proofDigest: `sha256:${'d'.repeat(64)}`,
    },
    telemetrySummary: {
      runsCompleted: 60,
      actual3TRate: 0.98,
      medianDurationSec: 98,
      avgSupportRefreshes: 0.1,
      deviceClass: 'windows_emu',
      server: 'CN',
    },
  };

  const waivedVerification: UgcVerificationMeta = {
    schemaVersion: 1,
    chaldeaDataVersion: '20261220',
    capabilityVersion: 'fgaa-cond-v1',
    simulationProof: null,
    waiver: {
      reason: 'unsupported_mechanic',
      note: '活动新机制特殊场地暂未建模',
    },
  };

  // Deliberately list missing-core & tampered BEFORE ready-high so default order != box_smart order!
  const mockDiscussions: UgcDiscussionListResult = {
    mode: 'graphql',
    sourceId: 'official',
    kind: 'party',
    hasNextPage: false,
    nextCursor: null,
    nextPage: null,
    totalCount: 4,
    items: [
      {
        id: 'disc-missing-core',
        number: 101,
        title: '[配队][CN][90++] 缺核心限定队',
        url: 'https://github.com/Heptagon196/FGAA/discussions/101',
        authorLogin: 'whale_author',
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-25T00:00:00Z',
        categoryName: '配队',
        isMine: false,
        commentCount: 2,
        itemType: 'party',
        region: 'cn',
        tags: ['90++'],
        isRepoReference: false,
        meta: {
          schemaVersion: 1,
          kind: 'fgaa.onlineParty',
          id: 'p-missing',
          displayName: '缺核心限定队',
          description: '',
          region: 'cn',
          tags: ['90++'],
          servantIds: [999001, 999002, 999003],
          craftEssenceIds: [999100],
          hasConditionalBattle: false,
          verification: missingCoreVerification,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-25T00:00:00Z',
        },
      },
      {
        id: 'disc-tampered',
        number: 102,
        title: '[配队][CN][90++] 虚报 100% 云配队',
        url: 'https://github.com/Heptagon196/FGAA/discussions/102',
        authorLogin: 'cloud_author',
        createdAt: '2026-12-21T00:00:00Z',
        updatedAt: '2026-12-25T00:00:00Z',
        categoryName: '配队',
        isMine: false,
        commentCount: 0,
        itemType: 'party',
        region: 'cn',
        tags: ['90++'],
        isRepoReference: false,
        meta: {
          schemaVersion: 1,
          kind: 'fgaa.onlineParty',
          id: 'p-tampered',
          displayName: '虚报 100% 云配队',
          description: '声称 100% 稳定',
          region: 'cn',
          tags: ['90++'],
          servantIds: [105600, 504500, 504500],
          craftEssenceIds: [940010, 940500],
          hasConditionalBattle: true,
          verification: tamperedVerification,
          createdAt: '2026-12-21T00:00:00Z',
          updatedAt: '2026-12-25T00:00:00Z',
        },
      },
      {
        id: 'disc-waived',
        number: 103,
        title: '[配队][CN][活动] 新机制豁免配队',
        url: 'https://github.com/Heptagon196/FGAA/discussions/103',
        authorLogin: 'pioneer_author',
        createdAt: '2026-12-22T00:00:00Z',
        updatedAt: '2026-12-25T00:00:00Z',
        categoryName: '配队',
        isMine: false,
        commentCount: 1,
        itemType: 'party',
        region: 'cn',
        tags: ['活动'],
        isRepoReference: false,
        meta: {
          schemaVersion: 1,
          kind: 'fgaa.onlineParty',
          id: 'p-waived',
          displayName: '新机制豁免配队',
          description: '新机制手测可用',
          region: 'cn',
          tags: ['活动'],
          servantIds: [105600, 504500, 504500],
          craftEssenceIds: [940010],
          hasConditionalBattle: false,
          verification: waivedVerification,
          createdAt: '2026-12-22T00:00:00Z',
          updatedAt: '2026-12-25T00:00:00Z',
        },
      },
      {
        id: 'disc-ready-high',
        number: 104,
        title: '[配队][CN][90++/6加成] 剑美杜莎 0缺项高稳 3T',
        url: 'https://github.com/Heptagon196/FGAA/discussions/104',
        authorLogin: 'honest_author',
        createdAt: '2026-12-23T00:00:00Z',
        updatedAt: '2026-12-25T00:00:00Z',
        categoryName: '配队',
        isMine: false,
        commentCount: 5,
        itemType: 'party',
        region: 'cn',
        tags: ['90++', '6加成'],
        isRepoReference: false,
        meta: {
          schemaVersion: 1,
          kind: 'fgaa.onlineParty',
          id: 'p-ready',
          displayName: '剑美杜莎 0缺项高稳 3T',
          description: '经 0.90 乱数实测',
          region: 'cn',
          tags: ['90++', '6加成'],
          servantIds: [105600, 504500, 504500],
          craftEssenceIds: [940010, 940500],
          hasConditionalBattle: false,
          verification: readyVerification,
          createdAt: '2026-12-23T00:00:00Z',
          updatedAt: '2026-12-25T00:00:00Z',
        },
      },
    ],
  };

  const loadedTampered: UgcLoadedDiscussion = {
    mode: 'graphql',
    kind: 'party',
    id: 'disc-tampered',
    number: 102,
    title: '[配队][CN][90++] 虚报 100% 云配队',
    url: 'https://github.com/Heptagon196/FGAA/discussions/102',
    authorLogin: 'cloud_author',
    createdAt: '2026-12-21T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    introduction: '声称 100% 稳定 3T',
    marker: 'party',
    meta: mockDiscussions.items[1].meta,
    manifest: { mode: 'inline', revision: 1, sha256: 'e'.repeat(64), byteLength: 512 },
    payload: tamperedConfig,
    repoRef: null,
    expectedRepoKind: null,
    isSubscribable: false,
  };

  const localLibrary = {
    version: 1,
    entries: [
      {
        id: 'local-party-1',
        data: buildHonestReadyParty('本地待发布剑美杜莎 3T'),
      },
    ],
  };
  const seedSnapshot = buildSeedAccountSnapshot(instanceId);
  const seedLiquidity = buildSeedLiquidity(instanceId, nowMs);
  const seedRuns = buildSeedTelemetryRuns(instanceId, nowMs);

  // Track every outbound network request to prove ZERO personal Box inventory upload!
  const outboundRequests: Array<{ url: string; postData: string }> = [];
  page.on('request', (req) => {
    outboundRequests.push({
      url: req.url(),
      postData: req.postData() ?? '',
    });
  });

  await page.routeWebSocket('**/api/ws', () => {});
  await setupCommonRoutes(page, instanceId);

  await page.addInitScript(
    ({ instId, library, snapshot, liquidity, runs, discussions, detailTampered }) => {
      localStorage.setItem('mxu-language', 'zh-CN');
      localStorage.setItem(
        'mxu-config-FGAA',
        JSON.stringify({
          version: '1.0',
          instances: [{ id: instId, name: '国服主号 CN', tasks: [] }],
          settings: { language: 'zh-CN', theme: 'light', onboardingCompleted: true },
          lastActiveInstanceId: instId,
        }),
      );
      localStorage.setItem('fgaa.battle-library.v1', JSON.stringify(library));
      localStorage.setItem(
        `fgaa_ai_store_v1:${instId}:CN:snapshot`,
        JSON.stringify({ version: 1, snapshot }),
      );
      localStorage.setItem('fgaa.telemetry.liquidity.v1', JSON.stringify(liquidity));
      localStorage.setItem('fgaa.telemetry.runs.v1', JSON.stringify(runs));

      const stressMap = new Map<string, string>();
      const publishedPayloads: unknown[] = [];
      (window as unknown as Record<string, unknown>).__E2E_PUBLISHED_PAYLOADS__ =
        publishedPayloads;

      (window as unknown as Record<string, unknown>).__TAURI__ = {};
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          switch (cmd) {
            case 'fgaa_read_document':
              if (args.key === 'library') {
                return localStorage.getItem('fgaa.battle-library.v1');
              }
              return null;
            case 'fgaa_save_document':
              if (args.key === 'library' && typeof args.value === 'string') {
                localStorage.setItem('fgaa.battle-library.v1', args.value);
              }
              return null;
            case 'fgaa_ai_store_load': {
              const pId = String(args.profileId ?? instId);
              const reg = String(args.region ?? 'CN');
              const ns = String(args.namespace ?? '');
              const exact = localStorage.getItem(`fgaa_ai_store_v1:${pId}:${reg}:${ns}`);
              if (exact) return exact;
              if (ns === 'snapshot') {
                return JSON.stringify({
                  version: 1,
                  snapshot: { ...snapshot, profileId: pId, region: reg },
                });
              }
              return null;
            }
            case 'fgaa_ai_store_save': {
              const pId = String(args.profileId ?? instId);
              const reg = String(args.region ?? 'CN');
              const ns = String(args.namespace ?? '');
              localStorage.setItem(
                `fgaa_ai_store_v1:${pId}:${reg}:${ns}`,
                String(args.payload ?? ''),
              );
              return null;
            }
            case 'fgaa_telemetry_query_runs': {
              const storedRuns = JSON.parse(
                localStorage.getItem('fgaa.telemetry.runs.v1') || '[]',
              );
              return {
                runs: storedRuns,
                rollups: [],
                stats: {
                  runCount: storedRuns.length,
                  rollupCount: 0,
                  independentDrawCount: 20,
                  runsBytes: 1024,
                  liquidityBytes: 1024,
                  lastUpdatedAt: Date.now(),
                },
              };
            }
            case 'fgaa_telemetry_load_liquidity':
              return localStorage.getItem('fgaa.telemetry.liquidity.v1');
            case 'fgaa_stress_report_save': {
              const key = `${String(args.planId)}::${String(args.inputFingerprint)}`;
              stressMap.set(key, String(args.payload ?? ''));
              return null;
            }
            case 'fgaa_stress_report_load': {
              const key = `${String(args.planId)}::${String(args.inputFingerprint)}`;
              return stressMap.get(key) ?? null;
            }
            case 'fgaa_stress_report_list': {
              const prefix = `${String(args.planId)}::`;
              const list: unknown[] = [];
              for (const [k, raw] of stressMap.entries()) {
                if (!k.startsWith(prefix)) continue;
                const rep = JSON.parse(raw);
                list.push({
                  planId: rep.planId,
                  fingerprint: rep.fingerprint.fingerprint,
                  createdAt: rep.createdAt,
                  profile: rep.profile,
                  simPassRate: rep.simPassRate,
                  execSafePassRate: rep.execSafePassRate,
                });
              }
              return list;
            }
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
                    enabled: true,
                    readonly: true,
                  },
                ],
              };
            case 'fgaa_ugc_token_status':
              return {
                configured: true,
                enabled: true,
                login: 'e2e_tester',
                tokenHint: 'ghp_***',
                backend: 'windows_cred',
              };
            case 'fgaa_ugc_list_discussions':
              return discussions;
            case 'fgaa_ugc_load_discussion':
              if (args.discussionId === 'disc-tampered') return detailTampered;
              return detailTampered;
            case 'fgaa_ugc_publish_discussion':
              publishedPayloads.push(args.payload);
              return {
                discussionId: `D_PUB_${publishedPayloads.length}`,
                number: 900 + publishedPayloads.length,
                url: `https://github.com/Heptagon196/FGAA/discussions/${900 + publishedPayloads.length}`,
                storageMode: 'inline',
                commentPartsCreated: 0,
              };
            case 'fgaa_ugc_build_manual_submission':
              publishedPayloads.push(args.payload);
              return {
                title: String(args.title ?? ''),
                body: 'manual-body',
                storageMode: 'inline',
                commentParts: [],
                attachmentFileName: null,
                attachmentBase64: null,
                attachmentSha256: null,
                instructions: 'paste',
              };
            case 'fgaa_ugc_load_collections':
              return { version: 1, revision: 'rev-1', collections: [] };
            case 'fgaa_ugc_list_external_skills':
              return [];
            case 'chaldea_data_status':
              return {
                phase: 'ready',
                ready: true,
                hasCache: true,
                dataVersion: 20261220,
                updatedUtc: '2026-12-20T00:00:00Z',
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
            default:
              return null;
          }
        },
      };
    },
    {
      instId: instanceId,
      library: localLibrary,
      snapshot: seedSnapshot,
      liquidity: seedLiquidity,
      runs: seedRuns,
      discussions: mockDiscussions,
      detailTampered: loadedTampered,
    },
  );

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await dismissDevStartup(page);

  // Navigate to Battle Library -> open Community Plaza
  const battleTab = page.getByRole('tab', { name: /战斗配置|配队库/ }).first();
  await expect(battleTab).toBeVisible({ timeout: 15_000 });
  await battleTab.click();

  // B-P0-2: Community Plaza entry converged into the Import / Acquire menu
  await page.getByTestId('battle-library-acquire-btn').click();
  const plazaBtn = page.getByTestId('battle-library-plaza-btn');
  await expect(plazaBtn).toBeVisible({ timeout: 10_000 });
  await plazaBtn.click();

  await expect(page.getByTestId('ugc-plaza-smart-sort-bar')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('ugc-plaza-card-disc-tampered')).toBeVisible();

  // Remote badges MUST NEVER be auto-trusted: tampered post starts as 'unverified_claim'
  await expect(page.getByTestId('ugc-plaza-verify-pill-disc-tampered')).toHaveAttribute(
    'data-verification-status',
    'unverified_claim',
  );
  // Waived post starts as 'waived_unverified'
  await expect(page.getByTestId('ugc-plaza-verify-pill-disc-waived')).toHaveAttribute(
    'data-verification-status',
    'waived_unverified',
  );

  // =========================================================================
  // 1. Tampered remote post (passRate 0.57 -> 1.00): one-click local re-verify -> red Mismatch!
  // =========================================================================
  await page.getByTestId('ugc-plaza-view-card-disc-tampered').click();
  await expect(page.getByTestId('ugc-plaza-detail-panel')).toBeVisible();
  await expect(page.getByTestId('ugc-verification-detail-status')).toHaveAttribute(
    'data-verification-status',
    'unverified_claim',
  );

  await page.getByTestId('ugc-verify-local-btn').click();
  await expect(page.getByTestId('ugc-verification-detail-status')).toHaveAttribute(
    'data-verification-status',
    'mismatch',
    { timeout: 15_000 },
  );
  await expect(page.getByTestId('ugc-verification-mismatch-alert')).toBeVisible();
  await expect(page.getByTestId('ugc-verification-mismatch-alert')).toContainText(
    '验证数据校验失败',
  );
  await expect(page.getByTestId('ugc-verification-mismatch-alert')).not.toContainText(
    'proof_digest_tampered',
  );
  await expect(page.getByTestId('ugc-verification-claimed-rate')).toContainText('100%');
  // Real recomputed rate from BatchStressRunner (~56.6%) must be visibly displayed and != 100%
  const actualRateText = (
    await page.getByTestId('ugc-verification-actual-rate').textContent()
  )?.trim();
  expect(actualRateText).toBeTruthy();
  expect(actualRateText).not.toBe('100%');
  expect(actualRateText).not.toBe('—');

  // =========================================================================
  // 2. Enable "我的 Box 优先" Smart Sort & assert ZERO network inventory upload
  // =========================================================================
  await page.getByTestId('ugc-plaza-sort-box_smart').click();
  await expect(page.getByTestId('ugc-plaza-sort-box_smart')).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // Order must place 0-missing >=98% ready build FIRST, and demote detected Mismatch to LAST!
  const orderedCardIds = await page
    .locator('[data-testid="ugc-plaza-card-list"] > [data-testid^="ugc-plaza-card-"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
  expect(orderedCardIds[0]).toBe('ugc-plaza-card-disc-ready-high');
  expect(orderedCardIds[orderedCardIds.length - 1]).toBe('ugc-plaza-card-disc-tampered');

  // Ready card shows 0-missing pill & local friend-pool support hit rate (80%)
  await expect(page.getByTestId('ugc-plaza-boxfit-disc-ready-high')).toHaveAttribute(
    'data-box-fit-tier',
    'ready',
  );
  await expect(page.getByTestId('ugc-plaza-card-disc-ready-high')).toContainText(
    /好友池命中 \d+(\.\d+)?%/,
  );

  // Assert ZERO outbound network request carried any personal Box/inventory data!
  for (const req of outboundRequests) {
    const combined = `${req.url} ${req.postData}`;
    expect(combined).not.toContain('PRIVATE_INVENTORY_TOKEN_DO_NOT_UPLOAD');
    expect(combined).not.toContain('box-secret-svt-105600');
    expect(combined).not.toContain('secret_box_inventory_marker');
  }

  // Capture Light Desktop screenshot of Browse + Mismatch + Box-first sort
  await assertNoHorizontalOverflow(page, 'Light desktop 1280x720 browse');
  await page.screenshot({
    path: testInfo.outputPath('p46a-browse-light-desktop.png'),
  });

  // C-P1-3: Secondary filters + local-only privacy badge live inside the Filter modal
  const openFiltersBtn = page.getByTestId('ugc-plaza-open-filters-btn');
  await openFiltersBtn.click();
  const filterModal = page.getByTestId('ugc-plaza-filter-modal');
  await expect(filterModal).toBeVisible();
  await expect(filterModal.getByTestId('ugc-plaza-local-privacy-badge')).toBeVisible();
  await filterModal.getByTestId('ugc-plaza-filter-nomismatch').check();
  await filterModal.getByRole('button', { name: '完成', exact: true }).click();
  await expect(filterModal).toBeHidden();
  await expect(page.getByTestId('ugc-plaza-filter-badge')).toHaveText('1');
  await expect(page.getByTestId('ugc-plaza-card-disc-tampered')).toHaveCount(0);

  await openFiltersBtn.click();
  await expect(filterModal).toBeVisible();
  await filterModal.getByTestId('ugc-plaza-filter-nomismatch').uncheck();
  await filterModal.getByRole('button', { name: '完成', exact: true }).click();
  await expect(filterModal).toBeHidden();
  await expect(page.getByTestId('ugc-plaza-card-disc-tampered')).toBeVisible();

  // =========================================================================
  // 3. Option A Mario-Maker Publish Gate (Blocked -> Waiver -> Precheck Verified)
  // =========================================================================
  await page.getByRole('tab', { name: '发布投稿' }).click();
  await expect(page.getByTestId('ugc-publish-gate-card')).toBeVisible();
  await expect(page.getByTestId('ugc-publish-gate-card')).toHaveAttribute(
    'data-gate-mode',
    'blocked',
  );
  await expect(page.getByTestId('ugc-publish-direct-btn')).toBeDisabled();
  await expect(page.getByTestId('ugc-publish-manual-btn')).toBeDisabled();

  // 3a. Checking explicit unsupported-mechanic waiver unlocks Publish with waiver metadata
  await page.getByTestId('ugc-publish-waiver-checkbox').check();
  await expect(page.getByTestId('ugc-publish-gate-card')).toHaveAttribute(
    'data-gate-mode',
    'waived',
  );
  await page.getByTestId('ugc-publish-waiver-note-input').fill('新机制特殊场地暂未建模');
  await expect(page.getByTestId('ugc-publish-direct-btn')).toBeEnabled();
  await page.getByTestId('ugc-publish-direct-btn').click();
  await expect(page.getByText(/发布成功/)).toBeVisible();

  // 3b. Unchecking waiver blocks again -> running 0.90 pre-publish check unlocks as verified!
  await page.getByTestId('ugc-publish-waiver-checkbox').uncheck();
  await expect(page.getByTestId('ugc-publish-gate-card')).toHaveAttribute(
    'data-gate-mode',
    'blocked',
  );
  await expect(page.getByTestId('ugc-publish-direct-btn')).toBeDisabled();

  await page.getByTestId('ugc-publish-run-precheck-btn').click();
  await expect(page.getByTestId('ugc-publish-gate-card')).toHaveAttribute(
    'data-gate-mode',
    'verified',
    { timeout: 15_000 },
  );
  await expect(page.getByTestId('ugc-publish-direct-btn')).toBeEnabled();
  await page.getByTestId('ugc-publish-direct-btn').click();

  // Inspect captured publish payloads: #1 has waiver, #2 has simulationProof + sanitized telemetry (0 PII)
  const published = await page.evaluate(
    () => (window as unknown as { __E2E_PUBLISHED_PAYLOADS__: unknown[] }).__E2E_PUBLISHED_PAYLOADS__,
  );
  expect(published.length).toBe(2);
  const waivedPayload = published[0] as { meta: { verification: UgcVerificationMeta } };
  expect(waivedPayload.meta.verification.waiver?.reason).toBe('unsupported_mechanic');
  expect(waivedPayload.meta.verification.waiver?.note).toContain('新机制特殊场地');

  const verifiedPayload = published[1] as { meta: { verification: UgcVerificationMeta } };
  expect(verifiedPayload.meta.verification.simulationProof?.passRate).toBeGreaterThan(0);
  expect(verifiedPayload.meta.verification.simulationProof?.proofDigest).toMatch(/^sha256:/);
  expect(verifiedPayload.meta.verification.telemetrySummary?.runsCompleted).toBe(5);
  expect(JSON.stringify(verifiedPayload)).not.toContain('secret-run-id-0');

  await page.screenshot({
    path: testInfo.outputPath('p46a-publish-light-desktop.png'),
  });

  // =========================================================================
  // 4. Mobile Light (390x844 & 844x390) Zero Horizontal Overflow Audit
  // =========================================================================
  await page.getByRole('tab', { name: '浏览广场' }).click();
  await expect(page.getByTestId('ugc-plaza-smart-sort-bar')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(page, 'Light mobile 390x844 browse');
  await page.screenshot({
    path: testInfo.outputPath('p46a-browse-light-mobile.png'),
  });

  await page.setViewportSize({ width: 844, height: 390 });
  await assertNoHorizontalOverflow(page, 'Light mobile 844x390 browse');

  // =========================================================================
  // 5. True Dark Mode (via Settings -> 外观 -> 深色) Desktop + Mobile Audit
  // =========================================================================
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: '全局设置' }).first().click();
  await page.getByRole('button', { name: /外观/ }).first().click();
  await page.getByRole('button', { name: /深色/ }).first().click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
    .toBe(true);

  await page.getByRole('tab', { name: /战斗配置|配队库/ }).first().click();
  await page.getByTestId('battle-library-acquire-btn').click();
  await page.getByTestId('battle-library-plaza-btn').click();
  await expect(page.getByTestId('ugc-plaza-smart-sort-bar')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('ugc-plaza-sort-box_smart').click();
  await expect(page.getByTestId('ugc-plaza-sort-box_smart')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.waitForTimeout(200);
  await assertNoHorizontalOverflow(page, 'Dark desktop 1280x720 browse');
  await page.screenshot({
    path: testInfo.outputPath('p46a-browse-dark-desktop.png'),
  });

  // Dark desktop 1280x720 Publish tab capture
  await page.getByRole('tab', { name: '发布投稿' }).click();
  await expect(page.getByTestId('ugc-publish-gate-card')).toBeVisible();
  await page.waitForTimeout(150);
  await assertNoHorizontalOverflow(page, 'Dark desktop 1280x720 publish');
  await page.screenshot({
    path: testInfo.outputPath('p46a-publish-dark-desktop.png'),
  });

  // Dark mobile 390x844 Browse + Publish captures
  await page.getByRole('tab', { name: '浏览广场' }).click();
  await expect(page.getByTestId('ugc-plaza-smart-sort-bar')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await assertNoHorizontalOverflow(page, 'Dark mobile 390x844 browse');
  await page.screenshot({
    path: testInfo.outputPath('p46a-browse-dark-mobile.png'),
  });

  await page.getByRole('tab', { name: '发布投稿' }).click();
  await expect(page.getByTestId('ugc-publish-gate-card')).toBeVisible();
  await page.waitForTimeout(150);
  await assertNoHorizontalOverflow(page, 'Dark mobile 390x844 publish');
  await page.screenshot({
    path: testInfo.outputPath('p46a-publish-dark-mobile.png'),
  });
});
