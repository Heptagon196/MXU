import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { createServer, type ViteDevServer } from 'vite';
import { agentConsoleEnUSDict } from '../../src/fgaa/locales/en-US/agentConsole.ts';
import { aiEnUS } from '../../src/fgaa/locales/en-US/ai.ts';
import { laplaceEnUSDict } from '../../src/fgaa/locales/en-US/laplace.ts';
import { agentConsoleJaJPDict } from '../../src/fgaa/locales/ja-JP/agentConsole.ts';
import { aiJaJP } from '../../src/fgaa/locales/ja-JP/ai.ts';
import { laplaceJaJPDict } from '../../src/fgaa/locales/ja-JP/laplace.ts';
import { agentConsoleKoKRDict } from '../../src/fgaa/locales/ko-KR/agentConsole.ts';
import { aiKoKR } from '../../src/fgaa/locales/ko-KR/ai.ts';
import { laplaceKoKRDict } from '../../src/fgaa/locales/ko-KR/laplace.ts';
import { agentConsoleZhCNDict } from '../../src/fgaa/locales/zh-CN/agentConsole.ts';
import { aiZhCN } from '../../src/fgaa/locales/zh-CN/ai.ts';
import { laplaceZhCNDict } from '../../src/fgaa/locales/zh-CN/laplace.ts';
import { agentConsoleZhTWDict } from '../../src/fgaa/locales/zh-TW/agentConsole.ts';
import { aiZhTW } from '../../src/fgaa/locales/zh-TW/ai.ts';
import { laplaceZhTWDict } from '../../src/fgaa/locales/zh-TW/laplace.ts';
import {
  DEFAULT_SESSION_CAPABILITIES,
  type OutboundRemotePeerRecord,
} from '../../src/fgaa/agentConsole/types.ts';
import type { DecodedTeamSummary } from '../../src/fgaa/laplace/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const fgaaDir = resolve(mxuRoot, 'src/fgaa');

const storage = new Map<string, string>();
let server: ViteDevServer;
let mxuI18n: typeof import('../../src/i18n/index.ts');
let fgaaI18n: typeof import('../../src/fgaa/i18n.ts');
let teamsMod: typeof import('../../src/fgaa/laplace/ChaldeaTeamsSearchPage.tsx');
let remoteSwitcherMod: typeof import('../../src/fgaa/agentConsole/RemoteTargetSwitcher.tsx');
let remotePiToolsMod: typeof import('../../src/fgaa/agentConsole/remotePiTools.ts');
let aiPageMod: typeof import('../../src/fgaa/ai/AiAssistantPage.tsx');
let aiHostBridgeMod: typeof import('../../src/fgaa/ai/aiHostBridge.ts');
let shellNavMod: typeof import('../../src/fgaa/shellNavigationStore.ts');

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: mxuI18n.default }, node),
  );
}

function collectLeafKeys(obj: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.set(full, value);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      collectLeafKeys(value, full, out);
    }
  }
  return out;
}

function makePeer(overrides: Partial<OutboundRemotePeerRecord> = {}): OutboundRemotePeerRecord {
  return {
    deviceId: 'android-peer-01',
    deviceName: 'Pixel 9 Pro',
    platform: 'android',
    ip: '192.168.1.42',
    port: 12702,
    grantedRole: 'operator',
    grantedCapabilities: { ...DEFAULT_SESSION_CAPABILITIES },
    tokenHint: '****1234',
    expectedProfileId: 'default',
    expectedRegion: 'CN',
    pairedAt: '2026-12-28T00:00:00Z',
    lastConnectedAt: '2026-12-28T01:00:00Z',
    ...overrides,
  };
}

before(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
      clear: () => {
        storage.clear();
      },
    },
  });

  server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-wave2-chaldea-ai-p0-${process.pid}`),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    ssr: { noExternal: ['zustand'] },
    plugins: [
      {
        name: 'zustand-ssr-live-state',
        transform(code, id) {
          if (id.includes('zustand') && code.includes('api.getInitialState()')) {
            return code.replaceAll('api.getInitialState()', 'api.getState()');
          }
          return null;
        },
      },
    ],
    appType: 'custom',
  });

  mxuI18n = await server.ssrLoadModule('/src/i18n/index.ts');
  fgaaI18n = await server.ssrLoadModule('/src/fgaa/i18n.ts');
  await mxuI18n.setLanguage('zh-CN');
  await fgaaI18n.ensureFgaaLocaleLoaded('zh-CN');

  teamsMod = await server.ssrLoadModule('/src/fgaa/laplace/ChaldeaTeamsSearchPage.tsx');
  remoteSwitcherMod = await server.ssrLoadModule('/src/fgaa/agentConsole/RemoteTargetSwitcher.tsx');
  remotePiToolsMod = await server.ssrLoadModule('/src/fgaa/agentConsole/remotePiTools.ts');
  aiPageMod = await server.ssrLoadModule('/src/fgaa/ai/AiAssistantPage.tsx');
  aiHostBridgeMod = await server.ssrLoadModule('/src/fgaa/ai/aiHostBridge.ts');
  shellNavMod = await server.ssrLoadModule('/src/fgaa/shellNavigationStore.ts');
});

after(async () => {
  await server?.close();
});

// ============================================================================
// C-P0-1: ChaldeaTeamsSearchPage (No magic 93000001, CatalogPicker, Streamlined Filters)
// ============================================================================

test('C-P0-1: ChaldeaTeamsSearchPage removes magic 93000001, wires CatalogPicker(quest/servant/ce/mc), and shows clear initial guide instead of empty error', () => {
  const src = readFileSync(resolve(fgaaDir, 'laplace/ChaldeaTeamsSearchPage.tsx'), 'utf8');
  assert.doesNotMatch(
    src,
    /93000001/,
    'ChaldeaTeamsSearchPage.tsx must not contain hardcoded magic quest ID 93000001',
  );
  assert.match(src, /import\('\.\.\/CatalogPicker'\)/);
  assert.match(src, /<LazyCatalogPicker[\s\S]*kind="quest"/);
  assert.match(src, /<LazyCatalogPicker[\s\S]*kind="servant"/);
  assert.match(src, /<LazyCatalogPicker[\s\S]*kind="craftEssence"/);
  assert.match(src, /<LazyCatalogPicker[\s\S]*kind="mysticCode"/);
  assert.match(src, /data-testid="teams-filters-modal"/);
  assert.match(src, /mobileVariant="sheet"/);

  const html = renderWithI18n(React.createElement(teamsMod.ChaldeaTeamsSearchPage, { region: 'cn' }));

  // Player-friendly subtitle replaces Rust decode / 2h cache engineering copy
  assert.match(html, /查作业并自动核对我的 Box 缺项/);
  assert.doesNotMatch(html, /原生 Rust 解码|2 小时本地缓存|93000001/);

  // Quest picker by name + optional power-user ID input (empty by default)
  assert.match(html, /data-testid="teams-quest-picker-btn"/);
  assert.match(html, /按活动 \/ 关卡名选择关卡/);
  assert.match(html, /data-testid="teams-quest-id-input"[^>]*value=""/);

  // Initial unsearched state shows welcoming guide with quest picker & ranking CTAs, not harsh empty error
  assert.match(html, /data-testid="teams-initial-guide"/);
  assert.match(html, /data-testid="teams-guide-pick-quest-btn"/);
  assert.match(html, /data-testid="teams-guide-ranking-btn"/);
  assert.doesNotMatch(html, /未找到匹配的队伍/);

  // Main filter bar keeps only the 2 high-frequency toggles + Filters modal button (no splayed ID inputs)
  assert.match(html, /data-testid="teams-filter-box-doable"/);
  assert.match(html, /data-testid="teams-filter-no-swap"/);
  assert.match(html, /data-testid="teams-open-filters-btn"/);
  assert.doesNotMatch(html, /data-testid="teams-filter-include-svt"/);
  assert.doesNotMatch(html, /data-testid="teams-filter-exclude-svt"/);
  assert.doesNotMatch(html, /data-testid="teams-filter-include-ce"/);

  // Without a Box snapshot, the Box-doable button stays clickable (no disabled attr / hover-only title)
  const boxBtnMatch = html.match(/<button[^>]*data-testid="teams-filter-box-doable"[^>]*>/);
  assert.ok(boxBtnMatch, 'Box-doable control must render as an interactive button');
  assert.doesNotMatch(boxBtnMatch[0], /\bdisabled\b/);
  assert.doesNotMatch(boxBtnMatch[0], /\btitle=/);
});

test('C-P0-1: countAdvancedLocalFilters and filterDecodedTeams preserve full local filtering fidelity', () => {
  const { countAdvancedLocalFilters, DEFAULT_LOCAL_TEAM_FILTERS, filterDecodedTeams } = teamsMod;

  assert.equal(countAdvancedLocalFilters(DEFAULT_LOCAL_TEAM_FILTERS), 0);
  // Main-bar toggles (boxDoableOnly, no_order_change) do not inflate the secondary filter modal badge
  assert.equal(
    countAdvancedLocalFilters({
      ...DEFAULT_LOCAL_TEAM_FILTERS,
      boxDoableOnly: true,
      orderChange: 'no_order_change',
    }),
    0,
  );
  // All secondary filter dimensions count accurately
  assert.equal(
    countAdvancedLocalFilters({
      ...DEFAULT_LOCAL_TEAM_FILTERS,
      includeServantIds: [504500, 105600],
      excludeServantIds: [2800100],
      includeCeId: 9400340,
      mysticCodeId: 20,
      orderChange: 'with_order_change',
      attackStyle: 'np_only',
      maxTurns: 3,
    }),
    8,
  );

  const teams: DecodedTeamSummary[] = [
    {
      id: 1,
      questId: 94000001,
      phase: 3,
      author: 'A',
      up: 20,
      down: 0,
      mysticCodeId: 20,
      turnCount: 3,
      hasOrderChange: false,
      hasCrit: false,
      dataV2: 'G1',
      slots: [{ slot: 0, svtId: 504500, ceId: 9400340 }],
      boxDeficits: [],
    },
    {
      id: 2,
      questId: 94000001,
      phase: 3,
      author: 'B',
      up: 10,
      down: 0,
      mysticCodeId: 10,
      turnCount: 4,
      hasOrderChange: true,
      hasCrit: true,
      dataV2: 'G2',
      slots: [{ slot: 0, svtId: 2800100, ceId: 9400340 }],
      boxDeficits: [],
    },
  ];

  const filtered = filterDecodedTeams(teams, {
    ...DEFAULT_LOCAL_TEAM_FILTERS,
    includeServantIds: [504500],
    excludeServantIds: [2800100],
    includeCeId: 9400340,
    mysticCodeId: 20,
    orderChange: 'no_order_change',
    attackStyle: 'np_only',
    maxTurns: 3,
  });
  assert.deepEqual(
    filtered.map((t) => t.id),
    [1],
  );
});

// ============================================================================
// C-P0-3: RemoteTargetSwitcher hidden when local + 0 paired peers
// ============================================================================

test('C-P0-3: RemoteTargetSwitcher hides completely when local with zero paired peers and reappears when paired or remote', () => {
  const { RemoteTargetSwitcher, shouldShowRemoteTargetSwitcher } = remoteSwitcherMod;
  const { useRemoteTargetStore } = remotePiToolsMod;

  const peer = makePeer();
  assert.equal(shouldShowRemoteTargetSwitcher({ kind: 'local' }, []), false);
  assert.equal(shouldShowRemoteTargetSwitcher({ kind: 'local' }, [peer]), true);
  assert.equal(
    shouldShowRemoteTargetSwitcher(
      {
        kind: 'remote_peer',
        peerId: peer.deviceId,
        deviceId: peer.deviceId,
        deviceName: peer.deviceName,
        role: peer.grantedRole,
        ip: peer.ip,
        port: peer.port,
        expectedProfileId: peer.expectedProfileId,
        expectedRegion: peer.expectedRegion,
      },
      [],
    ),
    true,
  );

  // Local + 0 paired peers -> renders empty markup (no persistent placeholder bar)
  useRemoteTargetStore.getState().reset();
  const hiddenHtml = renderWithI18n(
    React.createElement(RemoteTargetSwitcher, {
      localScope: { profileId: 'default', region: 'CN' },
      onOpenConsoleSettings: () => {},
    }),
  );
  assert.equal(hiddenHtml, '', 'RemoteTargetSwitcher must render null when no paired LAN peers exist');

  // Local + >= 1 paired peer -> automatically reveals switcher
  useRemoteTargetStore.setState({ remotePeers: [peer] });
  const visibleHtml = renderWithI18n(
    React.createElement(RemoteTargetSwitcher, {
      localScope: { profileId: 'default', region: 'CN' },
      onOpenConsoleSettings: () => {},
    }),
  );
  assert.match(visibleHtml, /data-testid="fgaa-remote-target-switcher"/);
  assert.match(visibleHtml, /data-testid="fgaa-remote-target-select"/);
  assert.match(visibleHtml, /Pixel 9 Pro/);

  useRemoteTargetStore.getState().reset();
});

// ============================================================================
// C-P0-3: AiAssistantPage 3-Tab Convergence, Skills Menu Reachability,
//         Background Task Badge, and One-Step Model Onboarding
// ============================================================================

test('C-P0-3: AiAssistantPage converges desktop & Android primary nav to 3 tabs, exposes Extensions menu, and shows 1-step onboarding card when unconfigured', () => {
  const { AiAssistantPage, PRIMARY_ASSISTANT_TABS, computeBackgroundTaskBadgeCount } = aiPageMod;
  const { useShellNavigationStore } = shellNavMod;
  const { useRemoteTargetStore } = remotePiToolsMod;
  const { sharedAccountScanReviewStore } = aiHostBridgeMod;

  assert.deepEqual([...PRIMARY_ASSISTANT_TABS], ['chat', 'plans', 'tasks']);
  assert.equal(
    computeBackgroundTaskBadgeCount({
      needsAttentionCount: 0,
      inProgressCount: 0,
      pendingScanDraftCount: 0,
    }),
    0,
  );
  assert.equal(
    computeBackgroundTaskBadgeCount({
      needsAttentionCount: 1,
      inProgressCount: 2,
      pendingScanDraftCount: 1,
    }),
    4,
  );

  useRemoteTargetStore.getState().reset();
  useShellNavigationStore.setState({
    page: 'assistant',
    assistantSubTab: 'chat',
    activeChatSessionId: null,
  });

  // Desktop SSR: 3 primary tabs only, no History/Skills primary tabs, hidden RemoteTargetSwitcher, onboarding card visible
  const desktopHtml = renderWithI18n(React.createElement(AiAssistantPage));
  assert.match(desktopHtml, /id="fgaa-ai-tab-chat"/);
  assert.match(desktopHtml, /id="fgaa-ai-tab-plans"/);
  assert.match(desktopHtml, /id="fgaa-ai-tab-tasks"/);
  assert.doesNotMatch(desktopHtml, /id="fgaa-ai-tab-history"/);
  assert.doesNotMatch(desktopHtml, /id="fgaa-ai-tab-skills"/);
  assert.match(desktopHtml, /计划与提醒/);
  assert.match(desktopHtml, /后台任务/);
  assert.match(desktopHtml, /最近会话/);
  assert.match(desktopHtml, /data-testid="fgaa-ai-more-menu-btn"/);
  assert.doesNotMatch(desktopHtml, /data-testid="fgaa-remote-target-switcher"/);

  // One-step onboarding card & local-available reassurance & composer CTA
  assert.match(desktopHtml, /data-testid="fgaa-ai-onboarding-card"/);
  assert.match(desktopHtml, /data-testid="fgaa-ai-onboarding-setup-btn"/);
  assert.match(desktopHtml, /data-testid="fgaa-ai-local-available-note"/);
  assert.match(desktopHtml, /data-testid="fgaa-ai-onboarding-plans-btn"/);
  assert.match(desktopHtml, /data-testid="fgaa-ai-composer-setup-btn"/);
  assert.match(desktopHtml, /本地图鉴数据/);
  assert.doesNotMatch(desktopHtml, /OpenAI 兼容服务|Chaldea 实库|长任务断点续做/);

  // Staging a pending account scan draft lights up the Background Tasks badge automatically
  sharedAccountScanReviewStore.stageDraft({
    draftId: 'draft_wave2_badge_test',
    runId: 'run_wave2_badge_test',
    profileId: 'default',
    region: 'CN',
    scope: 'materials',
    category: 'materials',
    server: 'Cn',
    stopReason: 'end_of_list',
    scannedScreens: 2,
    readOnlyEnforced: true,
    tapsEmitted: 0,
    swipesEmitted: 2,
    hasContinuityGap: false,
    verifiedRows: [],
    pendingReviewRows: [],
    capturedAt: '2026-12-28T08:00:00Z',
    status: 'pending_review',
  });
  try {
    const withDraftBadgeHtml = renderWithI18n(React.createElement(AiAssistantPage));
    assert.match(withDraftBadgeHtml, /data-testid="fgaa-ai-tasks-badge"[^>]*>1</);
  } finally {
    sharedAccountScanReviewStore.discardDraft('draft_wave2_badge_test');
  }

  // Skills secondary view remains 100% reachable and mounts ExternalSkillsPanel
  useShellNavigationStore.setState({
    page: 'assistant',
    assistantSubTab: 'skills',
    activeChatSessionId: null,
  });
  const skillsViewHtml = renderWithI18n(React.createElement(AiAssistantPage));
  assert.match(skillsViewHtml, /data-testid="fgaa-ai-secondary-back-btn"/);
  assert.match(skillsViewHtml, /扩展管理（技能库）/);

  // History secondary view remains reachable with full management UI
  useShellNavigationStore.setState({
    page: 'assistant',
    assistantSubTab: 'history',
    activeChatSessionId: null,
  });
  const historyViewHtml = renderWithI18n(React.createElement(AiAssistantPage));
  assert.match(historyViewHtml, /data-testid="fgaa-ai-secondary-back-btn"/);
  assert.match(historyViewHtml, /历史对话/);

  // Android SSR: 3 primary tabs + mobile history sheet trigger + more menu (zero stacked history/skills tabs)
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = { __FGAA_ANDROID__: true };
  useShellNavigationStore.setState({ assistantSubTab: 'chat' });
  try {
    const androidHtml = renderWithI18n(React.createElement(AiAssistantPage));
    assert.match(androidHtml, /id="fgaa-ai-tab-chat"/);
    assert.match(androidHtml, /id="fgaa-ai-tab-plans"/);
    assert.match(androidHtml, /id="fgaa-ai-tab-tasks"/);
    assert.doesNotMatch(androidHtml, /id="fgaa-ai-tab-history"/);
    assert.doesNotMatch(androidHtml, /id="fgaa-ai-tab-skills"/);
    assert.match(androidHtml, /data-testid="fgaa-ai-mobile-history-btn"/);
    assert.match(androidHtml, /data-testid="fgaa-ai-more-menu-btn"/);
    assert.match(androidHtml, /data-testid="fgaa-ai-onboarding-card"/);
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    useShellNavigationStore.setState({ assistantSubTab: 'chat' });
  }

  // Structural verification: AiProviderPresetModal, ExternalSkillsPanel menu entry, LAN pairing entry, single-topbar hook
  const aiSrc = readFileSync(resolve(fgaaDir, 'ai/AiAssistantPage.tsx'), 'utf8');
  assert.match(aiSrc, /<AiProviderPresetModal/);
  assert.match(aiSrc, /data-testid="fgaa-ai-menu-skills"/);
  assert.match(aiSrc, /data-testid="fgaa-ai-menu-pair-device"/);
  assert.match(aiSrc, /useMobileTopBarHeader\(/);
  assert.match(aiSrc, /!options\?\.bypassReadyCheck && !isAiReady/);
});

// ============================================================================
// 5-Locale Parity, Player-Friendly Copy & Theme Token Compliance
// ============================================================================

test('C-P0-1 & C-P0-3: 5-locale laplace/ai/agentConsole parity, jargon removal, and MXU theme tokens', () => {
  // 1. laplace 5-locale parity
  const laplaceDicts: Array<[string, Record<string, string>]> = [
    ['zh-CN', laplaceZhCNDict],
    ['zh-TW', laplaceZhTWDict],
    ['en-US', laplaceEnUSDict],
    ['ja-JP', laplaceJaJPDict],
    ['ko-KR', laplaceKoKRDict],
  ];
  const laplaceBaseKeys = Object.keys(laplaceZhCNDict).sort();
  for (const [locale, dict] of laplaceDicts) {
    assert.deepEqual(Object.keys(dict).sort(), laplaceBaseKeys, `${locale} laplace.ts key parity`);
    assert.equal(dict['teams.questIdPlaceholder'].includes('93000001'), false, `${locale} questIdPlaceholder must not hardcode 93000001`);
  }
  assert.equal(laplaceZhCNDict['teams.subtitle'], '查作业并自动核对我的 Box 缺项');
  assert.equal(laplaceZhTWDict['teams.subtitle'], '查作業並自動核對我的 Box 缺項');
  assert.equal(laplaceZhCNDict['teams.subtitle'].includes('Rust'), false);

  // 2. ai 5-locale parity & jargon cleanup
  const aiBundles: Array<[string, unknown]> = [
    ['zh-CN', aiZhCN],
    ['zh-TW', aiZhTW],
    ['en-US', aiEnUS],
    ['ja-JP', aiJaJP],
    ['ko-KR', aiKoKR],
  ];
  const aiBaseKeys = [...collectLeafKeys(aiZhCN).keys()].sort();
  for (const [locale, bundle] of aiBundles) {
    const leafMap = collectLeafKeys(bundle);
    assert.deepEqual([...leafMap.keys()].sort(), aiBaseKeys, `${locale} ai.ts key parity`);
    for (const [k, v] of leafMap.entries()) {
      assert.ok(v.trim().length > 0, `${locale} ai.ts:${k} must be non-empty`);
    }
  }
  assert.equal(aiZhCN.ai.tabs.plans, '计划与提醒');
  assert.equal(aiZhCN.ai.tabs.tasks, '后台任务');
  assert.match(aiZhCN.ai.chat.heroSubtitle, /本地图鉴数据/);
  const zhAiText = [...collectLeafKeys(aiZhCN).values(), ...collectLeafKeys(aiZhTW).values()].join('\n');
  for (const banned of [
    'OpenAI 兼容服务',
    'OpenAI 相容服務',
    'Chaldea 实库',
    'Chaldea 實庫',
    '长任务断点续做',
    '長任務斷點續做',
  ]) {
    assert.equal(zhAiText.includes(banned), false, `Removed jargon "${banned}" must not remain in zh ai locales`);
  }

  // 3. agentConsole 5-locale parity
  const consoleDicts: Array<[string, Record<string, string>]> = [
    ['zh-CN', agentConsoleZhCNDict],
    ['zh-TW', agentConsoleZhTWDict],
    ['en-US', agentConsoleEnUSDict],
    ['ja-JP', agentConsoleJaJPDict],
    ['ko-KR', agentConsoleKoKRDict],
  ];
  const consoleBaseKeys = Object.keys(agentConsoleZhCNDict).sort();
  for (const [locale, dict] of consoleDicts) {
    assert.deepEqual(Object.keys(dict).sort(), consoleBaseKeys, `${locale} agentConsole.ts key parity`);
  }

  // 4. Theme token guard on all modified TSX files
  const forbiddenColorPattern =
    /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|bg-accent\s+text-white)\b/;
  for (const rel of [
    'laplace/ChaldeaTeamsSearchPage.tsx',
    'ai/AiAssistantPage.tsx',
    'agentConsole/RemoteTargetSwitcher.tsx',
  ]) {
    const src = readFileSync(resolve(fgaaDir, rel), 'utf8');
    assert.doesNotMatch(src, forbiddenColorPattern, `${rel} must use MXU theme variables`);
  }
});
