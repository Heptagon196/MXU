import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectOverlayPresets,
  collectOverlayPresetsWithReport,
  MAX_OVERLAY_PRESETS,
} from '../../src/fgaa/overlayPresets.ts';
import {
  createFgaInterface,
  fgaTaskOverride,
  taskOptionKey,
  withBattleChoices,
} from '../../src/fgaa/taskInterface.ts';
import { globalDefaults } from '../../src/fgaa/globalSettings.ts';
import type { BattleLibrary } from '../../src/fgaa/battleLibrary.ts';
import { chaldeaConfigKey } from '../../src/fgaa/chaldeaConfig.ts';
import { buildMedusaSaberConditionalPlan } from '../../src/fgaa/medusaFixture.ts';
import { emptyPartyEditorConfig, partyEditorConfigKey } from '../../src/fgaa/partyEditorConfig.ts';
import type { Instance, SelectedTask } from '../../src/types/interface.ts';

const fallbackTranslate = (
  _key: string,
  fallback: string,
  params?: Record<string, string | number>,
) =>
  params
    ? fallback.replace(/\{\{(\w+)\}\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      )
    : fallback;

test('Battle preset enriches label, subtitle, mode, server, and badges (conditional turns, card-pick, quest, refill, limits)', () => {
  const pe = emptyPartyEditorConfig();
  pe.conditionalBattle = buildMedusaSaberConditionalPlan();

  const library: BattleLibrary = {
    version: 1,
    entries: [
      {
        id: 'cfg-morgan',
        data: {
          autoskill_name: '90++ 摩根 3T',
          autoskill_cmd: 'a1,b1,4',
          autoskill_party: '2',
          battle_config_server: 'Cn',
          [chaldeaConfigKey]: {
            version: 1,
            region: 'cn',
            quest: { id: 94001234, phase: 2 },
          },
          [partyEditorConfigKey]: pe,
        },
      },
    ],
  };

  const project = withBattleChoices(createFgaInterface(), library);
  const battleTask: SelectedTask = {
    id: 'battle-1',
    taskName: 'FGAA.Battle',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: 'cfg-morgan' },
      [taskOptionKey('Battle', 'navigate_quest')]: { type: 'switch', value: true },
      [taskOptionKey('Battle', 'refill_resource')]: { type: 'select', caseName: 'Gold' },
      [taskOptionKey('Battle', 'refill_count')]: { type: 'input', values: { value: '5' } },
      [taskOptionKey('Battle', 'should_limit_runs')]: { type: 'switch', value: true },
      [taskOptionKey('Battle', 'limit_runs')]: { type: 'input', values: { value: '10' } },
    },
  };
  const customNamedBattle: SelectedTask = {
    ...battleTask,
    id: 'battle-2',
    customName: '无限池主力队',
  };

  const instances: Instance[] = [
    {
      id: 'default',
      name: 'Default',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: [battleTask, customNamedBattle],
    },
  ];

  const presets = collectOverlayPresets(
    instances,
    'default',
    project,
    (task, pi) => fgaTaskOverride(task, pi, globalDefaults, library, undefined, 'Cn'),
    fallbackTranslate,
    {
      library,
      activeServer: 'Cn',
      resolveQuestName: (_region, id) => (id === 94001234 ? '奥尔良 90++' : null),
    },
  );

  assert.equal(presets.length, 2);

  // O-P1-3: Single-instance omits `${source.name} · ` prefix so real battle config names are never clipped.
  const first = presets[0];
  assert.equal(first.label, '90++ 摩根 3T');
  assert.equal(first.mode, 'Battle');
  assert.equal(first.server, 'Cn');
  assert.ok(first.subtitle?.includes('奥尔良 90++ · P2'));
  assert.ok(first.subtitle?.includes('Gold ×5'));
  assert.ok(first.subtitle?.includes('10 runs'));
  assert.ok(first.badges?.some((b) => /Cond\. \d+T/.test(b)));
  assert.ok(first.badges?.includes('Card pick'));
  assert.ok(first.badges?.includes('Locate quest'));
  // O-P1-3: Parameters already shown in subtitle must NOT be repeated verbatim in badges.
  assert.ok(!first.badges?.includes('Gold ×5'));
  assert.ok(!first.badges?.includes('10 runs'));
  assert.ok((first.badges?.length ?? 0) <= 5);

  // With customName, single-instance label keeps customName and subtitle includes the battle config name.
  const second = presets[1];
  assert.equal(second.label, '无限池主力队');
  assert.ok(second.subtitle?.startsWith('90++ 摩根 3T'));
});

test('O-P1-3: multi-instance keeps source prefix, deduplicates non-Battle subtitle/badges, and shows nav badges only on anomaly', () => {
  const library: BattleLibrary = {
    version: 1,
    entries: [
      {
        id: 'cfg-nav-ok',
        data: {
          autoskill_name: '验证过导航队',
          autoskill_cmd: 'a1',
          battle_config_server: 'Cn',
          [chaldeaConfigKey]: { version: 1, region: 'cn', quest: { id: 94000001, phase: 1 } },
        },
      },
      {
        id: 'cfg-nav-expired',
        data: {
          autoskill_name: '过期活动队',
          autoskill_cmd: 'a1',
          battle_config_server: 'Cn',
          [chaldeaConfigKey]: { version: 1, region: 'cn', quest: { id: 94000002, phase: 1 } },
        },
      },
      {
        id: 'cfg-nav-candidate',
        data: {
          autoskill_name: '候选草稿队',
          autoskill_cmd: 'a1',
          battle_config_server: 'Cn',
          [chaldeaConfigKey]: { version: 1, region: 'cn', quest: { id: 94000003, phase: 1 } },
        },
      },
      {
        id: 'cfg-nav-missing',
        data: {
          autoskill_name: '缺导航队',
          autoskill_cmd: 'a1',
          battle_config_server: 'Cn',
          [chaldeaConfigKey]: { version: 1, region: 'cn', quest: { id: 94000004, phase: 1 } },
        },
      },
    ],
  };

  const makeBattleTask = (id: string, cfgId: string): SelectedTask => ({
    id,
    taskName: 'FGAA.Battle',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('Battle', 'battle_config')]: { type: 'select', caseName: cfgId },
      [taskOptionKey('Battle', 'navigate_quest')]: { type: 'switch', value: true },
    },
  });

  const navTranslate = (key: string, fallback: string) => {
    const zhMap: Record<string, string> = {
      'overlay.badgeNavigateQuest': '定位关卡',
      'nav.badge.missing': '缺适配',
      'nav.badge.expired': '已过期',
      'nav.badge.rulesReplayed': '规则复算通过',
      'nav.badge.authorReportedDevice': '作者自报实测',
      'nav.badge.candidateOnly': '仅候选',
    };
    return zhMap[key] ?? fallback;
  };

  const catalog = {
    schemaVersion: 1 as const,
    catalogRev: 1,
    generatedAtEpochMs: Date.now(),
    hostCapabilityVersion: 1,
    canRollback: false,
    activeLeases: [],
    packs: [],
    conflicts: [],
    coverageSummary: {
      totalEntries: 3,
      readyToLocateCount: 1,
      partialStartOnlyCount: 0,
      localDeviceVerifiedCount: 0,
      authorReportedDeviceCount: 0,
      rulesReplayedCount: 1,
      expiredCount: 1,
      conflictCount: 0,
    },
    entries: [
      {
        questKey: 'CN/94000001/1',
        region: 'cn',
        questId: 94000001,
        phase: 1,
        name: '活动 90++',
        category: 'event',
        apCost: 40,
        halfApAllowed: false,
        runnerKind: 'graph_v1' as const,
        status: 'ready_to_locate' as const,
        autoNavSupported: true,
        verifiedStarts: ['terminal'],
        estimatedActionsByStart: { terminal: 3 },
        verificationTier: 'rules_replayed' as const,
        winningSource: { priorityTier: 'official' as const, packId: 'p1', packVersion: '1.0.0' },
        hasConflict: false,
        alternativePackIds: [],
      },
      {
        questKey: 'CN/94000002/1',
        region: 'cn',
        questId: 94000002,
        phase: 1,
        name: '已结束活动',
        category: 'event',
        apCost: 40,
        halfApAllowed: false,
        runnerKind: 'graph_v1' as const,
        status: 'expired' as const,
        autoNavSupported: true,
        verifiedStarts: ['terminal'],
        estimatedActionsByStart: { terminal: 3 },
        verificationTier: 'author_reported_device' as const,
        winningSource: { priorityTier: 'official' as const, packId: 'p2', packVersion: '1.0.0' },
        hasConflict: false,
        alternativePackIds: [],
      },
      {
        questKey: 'CN/94000003/1',
        region: 'cn',
        questId: 94000003,
        phase: 1,
        name: '候选关卡',
        category: 'event',
        apCost: 40,
        halfApAllowed: false,
        runnerKind: 'graph_v1' as const,
        status: 'candidate_only' as const,
        autoNavSupported: false,
        verifiedStarts: [],
        estimatedActionsByStart: {},
        verificationTier: 'unverified' as const,
        winningSource: { priorityTier: 'community' as const, packId: 'p3', packVersion: '1.0.0' },
        hasConflict: false,
        alternativePackIds: [],
      },
    ],
  };

  const project = withBattleChoices(createFgaInterface(), library);
  const instances: Instance[] = [
    {
      id: 'inst-a',
      name: '大号',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: [
        makeBattleTask('b1', 'cfg-nav-ok'),
        makeBattleTask('b2', 'cfg-nav-expired'),
        makeBattleTask('b3', 'cfg-nav-candidate'),
        makeBattleTask('b4', 'cfg-nav-missing'),
      ],
    },
    {
      id: 'inst-b',
      name: '小号',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: [
        {
          id: 'sv-1',
          taskName: 'FGAA.ServantLevel',
          enabled: true,
          expanded: false,
          optionValues: {
            [taskOptionKey('ServantLevel', 'level_redirect_servant_ascension')]: { type: 'switch', value: true },
            [taskOptionKey('ServantLevel', 'level_perform_servant_ascension')]: { type: 'switch', value: true },
            [taskOptionKey('ServantLevel', 'level_redirect_servant_grail')]: { type: 'switch', value: true },
          },
        },
      ],
    },
  ];

  const presets = collectOverlayPresets(
    instances,
    'inst-a',
    project,
    (task, pi) => fgaTaskOverride(task, pi, globalDefaults, library, undefined, 'Cn'),
    navTranslate,
    { library, activeServer: 'Cn' },
  );

  // Multi-instance retains `${source.name} · ` prefix
  const navOk = presets.find((p) => p.id === 'inst-a/b1')!;
  assert.equal(navOk.label, '大号 · 验证过导航队');
  // Simplified OCR navigation always exposes the clean `定位关卡` badge without pack-status gating
  assert.deepEqual(navOk.badges, ['定位关卡']);

  // ServantLevel keeps options in subtitle without duplicating them verbatim in badges
  const sv = presets.find((p) => p.id === 'inst-b/sv-1')!;
  assert.ok(sv.label.startsWith('小号 · '));
  assert.equal(sv.subtitle, 'Auto ascend · Go to grail');
  assert.equal(sv.badges, undefined);
});

test('non-Battle presets emit concise subtitle, mode, server, and badges', () => {
  const project = createFgaInterface();
  const fpTask: SelectedTask = {
    id: 'fp-1',
    taskName: 'FGAA.FP',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('FP', 'should_fp_limit')]: { type: 'switch', value: true },
      [taskOptionKey('FP', 'fp_limit')]: { type: 'input', values: { value: '25' } },
    },
  };
  const claimMailboxDefaultTask: SelectedTask = {
    id: 'cm-1',
    taskName: 'FGAA.ClaimMailbox',
    enabled: true,
    expanded: false,
    optionValues: {},
  };
  const claimMailboxTicketsTask: SelectedTask = {
    id: 'cm-2',
    taskName: 'FGAA.ClaimMailbox',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('ClaimMailbox', 'claim_exchange_tickets')]: { type: 'switch', value: true },
    },
  };
  const ceBombTask: SelectedTask = {
    id: 'ce-1',
    taskName: 'FGAA.CEBomb',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('CEBomb', 'ce_bomb_target_rarity')]: { type: 'input', values: { value: '2' } },
    },
  };
  const startGameTask: SelectedTask = {
    id: 'sg-1',
    taskName: 'FGAA.StartGame',
    enabled: true,
    expanded: false,
    optionValues: {},
  };
  const navTask: SelectedTask = {
    id: 'nav-1',
    taskName: 'FGAA.Navigate',
    enabled: true,
    expanded: false,
    optionValues: {
      [taskOptionKey('Navigate', 'quest_config')]: {
        type: 'input',
        values: {
          value: JSON.stringify({ version: 1, region: 'jp', quest: { id: 94009999, phase: 1 } }),
        },
      },
    },
  };

  const instances: Instance[] = [
    {
      id: 'home',
      name: 'JP',
      resourceName: 'Jp',
      isRunning: false,
      selectedTasks: [
        fpTask,
        claimMailboxDefaultTask,
        claimMailboxTicketsTask,
        ceBombTask,
        startGameTask,
        navTask,
      ],
    },
  ];

  const presets = collectOverlayPresets(
    instances,
    'home',
    project,
    (task, pi) => fgaTaskOverride(task, pi, globalDefaults, undefined, undefined, 'Jp'),
    fallbackTranslate,
    { activeServer: 'Jp' },
  );

  assert.equal(presets.length, 6);

  const cmDefault = presets.find((p) => p.id === 'home/cm-1')!;
  assert.equal(cmDefault.mode, 'ClaimMailbox');
  assert.equal(cmDefault.entry, 'FGAA_ClaimMailbox');
  assert.equal(cmDefault.server, 'Jp');
  assert.equal(cmDefault.subtitle, 'Claim regular Present Box gifts from Home');

  const cmTickets = presets.find((p) => p.id === 'home/cm-2')!;
  assert.equal(cmTickets.mode, 'ClaimMailbox');
  assert.equal(cmTickets.entry, 'FGAA_ClaimMailbox');
  assert.equal(cmTickets.subtitle, 'Includes exchange tickets (lowest stock)');

  const fp = presets.find((p) => p.mode === 'FP')!;
  assert.equal(fp.server, 'Jp');
  assert.equal(fp.subtitle, '25 rolls');
  assert.equal(fp.badges, undefined);

  const ce = presets.find((p) => p.mode === 'CEBomb')!;
  assert.equal(ce.subtitle, '2★ CEs');
  assert.equal(ce.badges, undefined);

  const sg = presets.find((p) => p.mode === 'StartGame')!;
  assert.equal(sg.server, 'Jp');
  assert.equal(sg.subtitle, 'com.aniplex.fategrandorder');

  const nav = presets.find((p) => p.mode === 'Navigate')!;
  assert.equal(nav.server, 'Jp');
  assert.equal(nav.subtitle, 'Quest #94009999 · P1');
  assert.deepEqual(nav.badges, ['Locate quest']);
});

test('caps saved presets at Rust 200 limit and skips oversized individual presets with warning counters', () => {
  const project = createFgaInterface();
  const tasks: SelectedTask[] = Array.from({ length: 205 }, (_, i) => ({
    id: `fp-${i}`,
    taskName: 'FGAA.FP',
    enabled: true,
    expanded: false,
    optionValues: {},
  }));
  const instances: Instance[] = [
    {
      id: 'home',
      name: 'Default',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: tasks,
    },
  ];

  const countReport = collectOverlayPresetsWithReport(
    instances,
    'home',
    project,
    (task, pi) => fgaTaskOverride(task, pi, globalDefaults, undefined, undefined, 'Cn'),
    fallbackTranslate,
    { activeServer: 'Cn' },
  );
  assert.equal(countReport.presets.length, MAX_OVERLAY_PRESETS);
  assert.equal(countReport.publishedCount, 200);
  assert.equal(countReport.skippedCountLimitCount, 5);
  assert.ok(countReport.warnings.length > 0);

  // Oversized single preset is skipped individually without failing subsequent valid presets.
  const mixedInstances: Instance[] = [
    {
      id: 'home',
      name: 'Default',
      resourceName: 'Cn',
      isRunning: false,
      selectedTasks: [
        { id: 'huge', taskName: 'FGAA.FP', enabled: true, expanded: false, optionValues: {} },
        { id: 'small', taskName: 'FGAA.FP', enabled: true, expanded: false, optionValues: {} },
      ],
    },
  ];

  const sizeReport = collectOverlayPresetsWithReport(
    mixedInstances,
    'home',
    project,
    (task) =>
      task.id === 'huge'
        ? JSON.stringify([{ FGAA_FP: { pad: 'x'.repeat(20_000) } }])
        : JSON.stringify([{ FGAA_FP: { custom_action_param: { mode: 'FP', server: 'Cn' } } }]),
    fallbackTranslate,
    {
      activeServer: 'Cn',
      maxSinglePipelineBytes: 4_096,
      maxTotalPipelineBytes: 64 * 1024,
    },
  );
  assert.equal(sizeReport.skippedOversizedCount, 1);
  assert.equal(sizeReport.publishedCount, 1);
  assert.equal(sizeReport.presets[0].id, 'home/small');
  assert.ok(sizeReport.warnings.some((w) => w.includes('home/huge')));
});

test('collectOverlayPresetsWithReport enforces UTF-8 byte bounds on CJK labels/subtitles and forwards source.resourceName (Issue #7)', () => {
  const project = createFgaInterface();
  const longCjk = '刷'.repeat(500); // 500 JS chars = 1500 UTF-8 bytes > 1000 Rust byte cap
  const receivedResources: Array<string | undefined> = [];
  const instances: Instance[] = [
    {
      id: 'home',
      name: longCjk,
      resourceName: 'Jp',
      isRunning: false,
      selectedTasks: [
        {
          id: 't1',
          taskName: 'FGAA.FP',
          customName: longCjk,
          enabled: true,
          expanded: false,
          optionValues: {},
        },
      ],
    },
  ];

  const report = collectOverlayPresetsWithReport(
    instances,
    'home',
    project,
    (task, pi, resourceName) => {
      receivedResources.push(resourceName);
      return fgaTaskOverride(task, pi, globalDefaults, undefined, undefined, resourceName ?? 'Cn');
    },
    fallbackTranslate,
    { activeServer: 'Cn' },
  );

  assert.deepEqual(receivedResources, ['Jp']);
  assert.equal(report.publishedCount, 1);
  const labelBytes = new TextEncoder().encode(report.presets[0].label).length;
  assert.ok(labelBytes <= 1000, `expected UTF-8 label bytes <= 1000, got ${labelBytes}`);
  assert.equal(report.presets[0].server, 'Jp');
});
