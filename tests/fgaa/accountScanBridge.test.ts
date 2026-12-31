import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
  AccountScanReviewStore,
  DEFAULT_ACCOUNT_SCAN_MAX_SCREENS,
  MAX_ACCOUNT_SCAN_SCREENS,
  applyAccountScanWriteback,
  buildAccountScanPipelineTasks,
  buildAccountScanTaskParams,
  deriveAccountScanScopesFromInteraction,
  isAccountScanReadOnlySafe,
  normalizeAccountScanScope,
  normalizeKotlinScanScope,
  parseAccountScanReportPayload,
  resolveAccountScanRowForDisplay,
  resolveScannedMaterial,
  type AccountScanCatalogIndex,
  type AccountScanTaskParamPayload,
} from '../../src/fgaa/ai/accountScanBridge';
import { AccountSnapshotStore } from '../../src/fgaa/ai/accountSnapshot';
import { AccountMemoryStore } from '../../src/fgaa/ai/accountMemory';
import { registerAccountAndMemoryTools } from '../../src/fgaa/ai/accountTools';
import { ArtifactStore } from '../../src/fgaa/ai/artifactStore';
import { HostToolRegistry } from '../../src/fgaa/ai/toolRegistry';
import type {
  buildHostCapabilities as BuildHostCapabilitiesFn,
  triggerLiveAccountScan as TriggerLiveAccountScanFn,
  TriggerLiveAccountScanDeps,
} from '../../src/fgaa/ai/aiHostBridge';
import type { Instance, ProjectInterface } from '../../src/types/interface';
import type { ProfileScope } from '../../src/fgaa/ai/types';

const here = dirname(fileURLToPath(import.meta.url));
const mxuRoot = resolve(here, '../..');
const SCOPE_CN: ProfileScope = { profileId: 'inst_cn', region: 'CN' };

async function withViteSsr<T>(
  fn: (load: (id: string) => Promise<Record<string, unknown>>) => Promise<T>,
): Promise<T> {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
  const server = await createServer({
    root: mxuRoot,
    configFile: false,
    cacheDir: join(tmpdir(), `mxu-account-scan-bridge-${process.pid}-${Date.now()}`),
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: { alias: { '@': join(mxuRoot, 'src') } },
    appType: 'custom',
  });
  try {
    return await fn((id) => server.ssrLoadModule(id));
  } finally {
    await server.close();
  }
}

function makeProjectInterface(): ProjectInterface {
  return {
    interface_version: 2,
    name: 'FGAA',
    version: '0.1.0',
    controller: [{ name: 'Android', type: 'Adb', display_short_side: 720 }],
    resource: [{ name: 'Cn', path: ['./resource'] }],
    task: [],
    agent: {
      child_exec: 'java',
      child_args: ['-jar', 'fgaa-engine.jar'],
    },
  };
}

function makeInstance(overrides?: Partial<Instance>): Instance {
  return {
    id: 'inst_cn',
    name: '国服模拟器',
    controllerName: 'Android',
    resourceName: 'Cn',
    selectedTasks: [],
    isRunning: false,
    ...overrides,
  };
}

test('AccountScan protocol v1 payload aligns with Kotlin MaaAccountScanController.parseRequest', () => {
  assert.equal(normalizeKotlinScanScope('materials'), 'materials');
  assert.equal(normalizeKotlinScanScope('servants'), 'servants');
  assert.equal(normalizeKotlinScanScope('craft_essences'), 'craft_essences');
  assert.equal(normalizeKotlinScanScope('servant_skills'), 'servant_skills');
  assert.equal(normalizeKotlinScanScope('servant_append_skills'), 'servant_append_skills');
  assert.equal(normalizeKotlinScanScope('servant_np'), 'servant_np');
  assert.equal(normalizeKotlinScanScope('servant_bond'), 'servant_bond');
  assert.equal(normalizeKotlinScanScope('class_boards'), 'class_board');
  assert.equal(normalizeKotlinScanScope('grand_class_boards'), 'grand_class_board');

  // Scope normalization handles all new scopes and aliases without falling through to materials
  assert.equal(normalizeAccountScanScope('craft_essences'), 'craft_essences');
  assert.equal(normalizeAccountScanScope('craft_essence_list'), 'craft_essences');
  assert.equal(normalizeAccountScanScope('ce'), 'craft_essences');
  assert.equal(normalizeAccountScanScope('skill_enhance_servants'), 'servant_skills');
  assert.equal(normalizeAccountScanScope('append_skill_enhance_servants'), 'servant_append_skills');
  assert.equal(normalizeAccountScanScope('np_enhance_servants'), 'servant_np');
  assert.equal(normalizeAccountScanScope('servants_bond'), 'servant_bond');

  const defaultParam = buildAccountScanTaskParams({
    scope: 'craft_essences',
    region: 'CN',
  });
  assert.equal(defaultParam.launcher.scope, 'craft_essences');
  assert.equal(defaultParam.launcher.maxScreens, DEFAULT_ACCOUNT_SCAN_MAX_SCREENS);
  assert.equal(defaultParam.launcher.maxScreens, 80);

  const param = buildAccountScanTaskParams({
    scope: 'class_boards',
    region: 'CN',
    maxScreens: 12,
    autoNavigate: true,
    taskId: 'scan_cb_01',
  });
  assert.deepEqual(param, {
    protocol: 1,
    taskId: 'scan_cb_01',
    mode: 'AccountScan',
    server: 'Cn',
    launcher: {
      scope: 'class_board',
      maxScreens: 12,
      autoNavigate: true,
    },
  });

  const jpParam = buildAccountScanTaskParams({
    scope: 'grand_class_boards',
    region: 'JP',
    maxScreens: 200,
    autoNavigate: false,
  });
  assert.equal(jpParam.server, 'Jp');
  assert.equal(jpParam.launcher.scope, 'grand_class_board');
  assert.equal(jpParam.launcher.maxScreens, MAX_ACCOUNT_SCAN_SCREENS);
  assert.equal(jpParam.launcher.maxScreens, 160);
  assert.equal(jpParam.launcher.autoNavigate, false);
  assert(jpParam.taskId.length > 0 && jpParam.taskId.length <= 80);
});

test('buildAccountScanPipelineTasks produces optional FGAA_StartGame + per-scope FGAA_AccountScan TaskConfig[]', () => {
  const { tasks, taskParams } = buildAccountScanPipelineTasks({
    scopes: ['materials', 'servants', 'class_boards', 'materials'],
    region: 'CN',
    launchGame: true,
    autoNavigate: true,
    maxScreens: 10,
    batchId: 'batch42',
  });

  // Deduplicates repeated scope and prepends FGAA_StartGame
  assert.equal(tasks.length, 4);
  assert.equal(taskParams.length, 3);

  assert.equal(tasks[0].entry, 'FGAA_StartGame');
  const startOverride = JSON.parse(tasks[0].pipeline_override) as Array<Record<string, any>>;
  assert.equal(startOverride[0].FGAA_StartGame.package, 'com.bilibili.fatego');
  assert.equal(startOverride[0].FGAA_StartGame.next, undefined);

  const scopesEmitted: string[] = [];
  for (let i = 1; i < tasks.length; i++) {
    assert.equal(tasks[i].entry, 'FGAA_AccountScan');
    const override = JSON.parse(tasks[i].pipeline_override) as Array<Record<string, any>>;
    const node = override[0].FGAA_AccountScan;
    assert.equal(node.recognition, 'DirectHit');
    assert.equal(node.action, 'Custom');
    assert.equal(node.custom_action, 'FGAA_RUN');
    const customParam = node.custom_action_param as AccountScanTaskParamPayload;
    assert.equal(customParam.protocol, 1);
    assert.equal(customParam.mode, 'AccountScan');
    assert.equal(customParam.server, 'Cn');
    assert.equal(customParam.launcher.autoNavigate, true);
    scopesEmitted.push(customParam.launcher.scope);
  }
  assert.deepEqual(scopesEmitted, ['materials', 'servants', 'class_board']);

  // JP server includes FGAA_Login_Jp_Entry next node
  const jpBuilt = buildAccountScanPipelineTasks({
    scopes: ['materials'],
    region: 'JP',
    launchGame: true,
  });
  const jpStart = JSON.parse(jpBuilt.tasks[0].pipeline_override) as Array<Record<string, any>>;
  assert.equal(jpStart[0].FGAA_StartGame.package, 'com.aniplex.fategrandorder');
  assert.deepEqual(jpStart[0].FGAA_StartGame.next, ['FGAA_Login_Jp_Entry']);

  // Standard MaaFramework pipeline entry `FGAA_AccountScan` registered in resources/mxu/resource/pipeline/fgaa.json
  const fgaaPipelinePath = resolve(mxuRoot, '../../resources/mxu/resource/pipeline/fgaa.json');
  if (existsSync(fgaaPipelinePath)) {
    const pipelineJson = JSON.parse(readFileSync(fgaaPipelinePath, 'utf8')) as Record<
      string,
      { recognition?: string; action?: string; custom_action?: string }
    >;
    assert.deepEqual(pipelineJson.FGAA_AccountScan, {
      recognition: 'DirectHit',
      action: 'Custom',
      custom_action: 'FGAA_RUN',
    });
  }
});

test('deriveAccountScanScopesFromInteraction derives scopes from scan_scope option, estimatedPages, and prompt', () => {
  const fullPromptScopes = deriveAccountScanScopesFromInteraction(
    {
      title: '授权账号只读扫描',
      description: '读取账号状态',
      estimatedPages: ['持有道具', '灵基一览', '职阶星图'],
      resumeContext: {
        originalPrompt: '直接帮我调用自动化在后台启动FGO，扫描我的素材库存、从者练度和职阶星图',
      },
    },
    { groupSelections: { scan_scope: ['missing_only'] } },
  );
  assert.deepEqual(fullPromptScopes, ['materials', 'servants', 'class_boards']);

  const allItemsOption = deriveAccountScanScopesFromInteraction(
    {
      title: '扫描确认',
      description: '需要扫描账号',
    },
    { groupSelections: { scan_scope: ['all_servants_items'] } },
  );
  assert.deepEqual(allItemsOption, ['materials', 'servants']);

  const customBoardsOption = deriveAccountScanScopesFromInteraction(
    {
      title: '星图扫描',
      description: '读取星图',
    },
    { groupSelections: { scan_scope: ['custom_ce_boards'] } },
  );
  assert.deepEqual(customBoardsOption, ['craft_essences', 'class_boards', 'grand_class_boards']);

  const ceAndDeepPrompt = deriveAccountScanScopesFromInteraction(
    {
      title: '深度扫描',
      description: '读取概念礼装、技能强化、追加技能、宝具等级与牵绊等级',
    },
    { groupSelections: { scan_scope: ['missing_only'] } },
  );
  assert.deepEqual(ceAndDeepPrompt, [
    'servant_skills',
    'servant_append_skills',
    'servant_np',
    'servant_bond',
    'craft_essences',
  ]);

  const grandOnly = deriveAccountScanScopesFromInteraction(
    {
      title: '扫描冠位星图',
      description: '仅检查冠位星图进度',
      estimatedPages: ['冠位星图'],
    },
    { groupSelections: { scan_scope: ['missing_only'] } },
  );
  assert.deepEqual(grandOnly, ['grand_class_boards']);
});

test('read-only guard permits whitelisted navigationTapsEmitted while rejecting any mutating tap', () => {
  const safeWithNav = parseAccountScanReportPayload(
    {
      scope: 'materials',
      category: 'INVENTORY_MATERIALS',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 3,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 5,
      mutatingTapsEmitted: 0,
      swipesEmitted: 2,
      verifiedRows: [
        {
          rowKey: 'mat:bone',
          entityId: '6505',
          displayName: '凶骨',
          confidence: 0.96,
          fields: { count: '230/999' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_nav_safe', scope: SCOPE_CN },
  );
  assert.ok(safeWithNav);
  assert.equal(safeWithNav.navigationTapsEmitted, 5);
  assert.equal(safeWithNav.mutatingTapsEmitted, 0);
  assert.equal(isAccountScanReadOnlySafe(safeWithNav), true);

  const snapshots = new AccountSnapshotStore();
  const artifacts = new ArtifactStore();
  const okWrite = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: safeWithNav,
  });
  assert.equal(okWrite.ok, true);
  assert.equal(snapshots.getOrCreate(SCOPE_CN).inventory['6505']?.quantity, 230);

  // Any mutating tap MUST be strictly rejected
  const rejectedMutating = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: { ...safeWithNav, mutatingTapsEmitted: 1 },
  });
  assert.equal(rejectedMutating.ok, false);
  assert(rejectedMutating.reason?.includes('READ_ONLY_VIOLATION'));

  // Any readOnlyEnforced=false MUST be strictly rejected
  const rejectedFlag = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: { ...safeWithNav, readOnlyEnforced: false },
  });
  assert.equal(rejectedFlag.ok, false);
  assert(rejectedFlag.reason?.includes('READ_ONLY_VIOLATION'));
});

test('applyAccountScanWriteback writes class_boards and grand_class_boards into AccountSnapshotStore', () => {
  const snapshots = new AccountSnapshotStore();
  const artifacts = new ArtifactStore();

  // Seed existing exact Saber nodes to confirm partial scan preserves them while updating score
  snapshots.mergePartialScan(SCOPE_CN, {
    scanBatchId: 'seed_1',
    observedAt: '2026-12-22T00:00:00Z',
    source: 'chaldea_import',
    classBoards: [
      {
        boardKind: 'class',
        boardKey: 'saber',
        visibleTotalScore: 10,
        nodes: [{ nodeId: 'saber_np_1', effectType: 'np_damage', bonusPercent: 10, status: 'enhanced' }],
        coverage: 'confirmed',
        meta: { source: 'chaldea_import', observedAt: '2026-12-22T00:00:00Z', confidence: 1 },
      },
    ],
  });

  const classBoardDraft = parseAccountScanReportPayload(
    {
      scope: 'class_board',
      category: 'CLASS_BOARD',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_WITH_PENDING_REVIEW',
      scannedScreens: 1,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 3,
      mutatingTapsEmitted: 0,
      swipesEmitted: 0,
      verifiedRows: [
        {
          rowKey: 'class_board:saber',
          entityId: 'saber',
          displayName: '剑阶',
          confidence: 0.94,
          fields: { boardKey: 'saber', unlocked: '45', total: '62', ratio: '45/62' },
        },
      ],
      pendingReviewRows: [
        {
          rowKey: 'class_board:extra1',
          entityId: 'extra1',
          displayName: 'Extra I',
          confidence: 0.65,
          fields: { ratio: '12/62' },
        },
      ],
    },
    { runId: 'run_cb_1', scope: SCOPE_CN },
  );
  assert.ok(classBoardDraft);
  assert.equal(classBoardDraft.scope, 'class_boards');

  const reviewStore = new AccountScanReviewStore();
  reviewStore.stageDraft(classBoardDraft);
  const cbRes = reviewStore.confirmApply({
    draftId: classBoardDraft.draftId,
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    acceptedPendingRowKeys: ['class_board:extra1'],
    editedFieldsByRowKey: { 'class_board:extra1': { ratio: '18/62' } },
  });
  assert.equal(cbRes.ok, true);

  const afterCb = snapshots.getOrCreate(SCOPE_CN);
  assert.equal(afterCb.classBoards.saber?.boardKind, 'class');
  assert.equal(afterCb.classBoards.saber?.visibleTotalScore, 45);
  assert.equal(afterCb.classBoards.saber?.nodes.length, 1, 'existing exact nodes must be preserved');
  assert.equal(afterCb.classBoards.extra1?.visibleTotalScore, 18);
  assert.equal(afterCb.classBoards.extra1?.meta.manuallyCorrected, true);
  assert.equal(afterCb.coverageByDomain.class_boards.state, 'confirmed');

  // Grand class board writeback
  const grandDraft = parseAccountScanReportPayload(
    {
      scope: 'grand_class_board',
      category: 'GRAND_CLASS_BOARD',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 1,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 2,
      mutatingTapsEmitted: 0,
      swipesEmitted: 0,
      verifiedRows: [
        {
          rowKey: 'grand_board:archer',
          entityId: 'archer',
          displayName: '弓阶',
          confidence: 0.92,
          fields: { unlocked: '8', total: '12', ratio: '8/12', grandServantId: '200100' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_gcb_1', scope: SCOPE_CN },
  );
  assert.ok(grandDraft);
  const gcbRes = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: grandDraft,
  });
  assert.equal(gcbRes.ok, true);
  const afterGcb = snapshots.getOrCreate(SCOPE_CN);
  assert.equal(afterGcb.grandClassBoards.archer?.boardKind, 'grand');
  assert.equal(afterGcb.grandClassBoards.archer?.visibleTotalScore, 8);
  assert.equal(afterGcb.grandClassBoards.archer?.grandServantId, 200100);
  assert.equal(afterGcb.coverageByDomain.grand_boards.state, 'confirmed');
});

test('triggerLiveAccountScan dispatches real maaService.startTasks and buildHostCapabilities checks configured ADB/Win32 & connected instances', async () => {
  await withViteSsr(async (load) => {
    const { triggerLiveAccountScan, buildHostCapabilities } = (await load(
      '/src/fgaa/ai/aiHostBridge.ts',
    )) as {
      triggerLiveAccountScan: typeof TriggerLiveAccountScanFn;
      buildHostCapabilities: typeof BuildHostCapabilitiesFn;
    };

    // 1. Offline / non-Tauri returns explicit HOST_REQUIRED
    const nonTauriRes = await triggerLiveAccountScan(
      { scopes: ['materials'], region: 'CN' },
      { isTauriEnv: () => false },
    );
    assert.equal(nonTauriRes.ok, false);
    assert(nonTauriRes.reason?.includes('HOST_REQUIRED'));

    // 2. Real MaaFramework dispatch with launchGame + auto-connect saved ADB + resource load
    const calls: {
      connected?: unknown;
      loadedPaths?: string[];
      started?: { instanceId: string; tasks: unknown[]; agentConfigs: unknown; cwd?: string; tcpCompatMode?: boolean; piEnvs?: Record<string, string>; controllerInfo?: unknown };
      runningHistory: boolean[];
    } = { runningHistory: [] };

    const inst = makeInstance({
      savedDevice: { adbDeviceAddress: '127.0.0.1:5554', adbDeviceName: 'emulator-5554' },
    });
    let connectedFlag = false;
    let resourceLoadedFlag = false;

    const deps: TriggerLiveAccountScanDeps = {
      isTauriEnv: () => true,
      getAppState: () => ({
        instances: [inst],
        getActiveInstance: () => inst,
        projectInterface: makeProjectInterface(),
        selectedController: { inst_cn: 'Android' },
        selectedResource: { inst_cn: 'Cn' },
        instanceConnectionStatus: connectedFlag ? { inst_cn: 'Connected' } : { inst_cn: 'Disconnected' },
        instanceResourceLoaded: { inst_cn: resourceLoadedFlag },
        cachedAdbDevices: [],
        cachedWin32Windows: [],
        basePath: 'C:/FGAA',
        tcpCompatMode: true,
        language: 'zh-CN',
        interfaceTranslations: {},
        maaVersion: '5.0.0',
        updateInstance: (_id, updates) => {
          if (typeof updates.isRunning === 'boolean') {
            inst.isRunning = updates.isRunning;
            calls.runningHistory.push(updates.isRunning);
          }
        },
        setInstanceConnectionStatus: (_id, status) => {
          connectedFlag = status === 'Connected';
        },
        setInstanceResourceLoaded: (_id, loaded) => {
          resourceLoadedFlag = loaded;
        },
        setInstanceTaskStatus: () => {},
        registerTaskIdName: () => {},
        registerEntryTaskName: () => {},
      }),
      maa: {
        createInstance: async () => {},
        getInstanceState: async () => ({
          connectionStatus: connectedFlag ? 'Connected' : 'Disconnected',
          resourceLoaded: resourceLoadedFlag,
          isRunning: inst.isRunning,
          currentTaskId: null,
        }),
        findAdbDevices: async () => [
          {
            name: 'emulator-5554',
            adb_path: 'adb.exe',
            address: '127.0.0.1:5554',
            screencap_methods: '1',
            input_methods: '1',
            config: '{}',
          },
        ],
        findWin32Windows: async () => [],
        connectController: async (_id, cfg) => {
          calls.connected = cfg;
          return 101;
        },
        loadResource: async (_id, paths) => {
          calls.loadedPaths = paths;
          return [201];
        },
        startTasks: async (instanceId, tasks, agentConfigs, cwd, tcpCompatMode, piEnvs, controllerInfo) => {
          calls.started = { instanceId, tasks, agentConfigs, cwd, tcpCompatMode, piEnvs, controllerInfo };
          return tasks.map((_, idx) => 300 + idx);
        },
      },
      startCallbackListener: async () => {},
      waitForCtrl: async () => 'succeeded',
      waitForRes: async () => 'succeeded',
    };

    const res = await triggerLiveAccountScan(
      {
        scopes: ['materials', 'servants', 'class_boards'],
        region: 'CN',
        launchGame: true,
        autoNavigate: true,
        maxScreens: 10,
      },
      deps,
    );

    assert.equal(res.ok, true);
    assert.equal(res.instanceId, 'inst_cn');
    assert.deepEqual(res.taskIds, [300, 301, 302, 303]);
    assert.ok(calls.connected, 'must auto-connect saved ADB device');
    assert.deepEqual(calls.loadedPaths, ['C:/FGAA/resource']);
    assert.ok(calls.started);
    assert.equal(calls.started.tasks.length, 4);
    assert.equal(calls.started.cwd, 'C:/FGAA');
    assert.equal(calls.started.tcpCompatMode, true);
    assert.ok(Array.isArray(calls.started.agentConfigs) && (calls.started.agentConfigs as unknown[]).length === 1);
    assert.ok(calls.started.piEnvs?.PI_CLIENT_NAME === 'MXU');

    // 3. Busy instance is rejected without overwriting running state
    const busyRes = await triggerLiveAccountScan(
      { scopes: ['materials'], region: 'CN' },
      deps,
    );
    assert.equal(busyRes.ok, false);
    assert(busyRes.reason?.includes('INSTANCE_BUSY'));

    // 4. startTasks rejection resets isRunning back to false
    inst.isRunning = false;
    const failRes = await triggerLiveAccountScan(
      { scopes: ['materials'], region: 'CN' },
      {
        ...deps,
        maa: {
          ...deps.maa!,
          startTasks: async () => {
            throw new Error('AGENT_SPAWN_FAILED');
          },
        },
      },
    );
    assert.equal(failRes.ok, false);
    assert(failRes.reason?.includes('AGENT_SPAWN_FAILED'));
    assert.equal(inst.isRunning, false);

    // 5. Cold/unregistered backend instance (!backendState) calls createInstance BEFORE connect/load/start
    const coldEvents: string[] = [];
    let backendExists = false;
    let coldConnected = false;
    let coldResourceLoaded = false;
    const coldInst = makeInstance({
      id: 'inst_cold',
      name: '冷启动模拟器',
      savedDevice: { adbDeviceAddress: '127.0.0.1:5554', adbDeviceName: 'emulator-5554' },
    });
    const coldRes = await triggerLiveAccountScan(
      { scopes: ['materials'], region: 'CN', launchGame: true, instanceId: 'inst_cold' },
      {
        ...deps,
        getAppState: () => ({
          ...deps.getAppState!(),
          instances: [coldInst],
          getActiveInstance: () => coldInst,
          selectedController: { inst_cold: 'Android' },
          selectedResource: { inst_cold: 'Cn' },
          instanceConnectionStatus: { inst_cold: coldConnected ? 'Connected' : 'Disconnected' },
          instanceResourceLoaded: { inst_cold: coldResourceLoaded },
          updateInstance: (_id, updates) => {
            if (typeof updates.isRunning === 'boolean') coldInst.isRunning = updates.isRunning;
          },
          setInstanceConnectionStatus: (_id, status) => {
            coldConnected = status === 'Connected';
          },
          setInstanceResourceLoaded: (_id, loaded) => {
            coldResourceLoaded = loaded;
          },
        }),
        maa: {
          ...deps.maa!,
          getInstanceState: async () =>
            backendExists
              ? {
                  connectionStatus: coldConnected ? 'Connected' : 'Disconnected',
                  resourceLoaded: coldResourceLoaded,
                  isRunning: coldInst.isRunning,
                  currentTaskId: null,
                }
              : null,
          createInstance: async (id) => {
            coldEvents.push(`create:${id}`);
            backendExists = true;
          },
          connectController: async (id) => {
            assert.equal(backendExists, true, 'createInstance must run before connectController');
            coldEvents.push(`connect:${id}`);
            coldConnected = true;
            return 102;
          },
          loadResource: async (id) => {
            assert.equal(backendExists, true, 'createInstance must run before loadResource');
            coldEvents.push(`load:${id}`);
            coldResourceLoaded = true;
            return [202];
          },
          startTasks: async (id, tasks) => {
            assert.equal(backendExists, true, 'createInstance must run before startTasks');
            coldEvents.push(`start:${id}:${tasks.length}`);
            return tasks.map((_, i) => 400 + i);
          },
        },
      },
    );
    assert.equal(coldRes.ok, true);
    assert.deepEqual(coldEvents, [
      'create:inst_cold',
      'connect:inst_cold',
      'load:inst_cold',
      'start:inst_cold:2',
    ]);

    // 6. buildHostCapabilities checks configured ADB/Win32 & connected instances
    const pi = makeProjectInterface();
    const configuredIdle = makeInstance({
      savedDevice: { adbDeviceAddress: '127.0.0.1:5554', adbDeviceName: 'emulator-5554' },
    });

    const capsIdle = buildHostCapabilities(SCOPE_CN, {
      isAndroid: false,
      hasPreviousSnapshot: false,
      store: {
        instances: [configuredIdle],
        getActiveInstance: () => configuredIdle,
        instanceConnectionStatus: { inst_cn: 'Disconnected' },
        selectedController: { inst_cn: 'Android' },
        projectInterface: pi,
        cachedAdbDevices: [],
        cachedWin32Windows: [],
      },
    });
    assert.equal(capsIdle.hasAvailableBackgroundInstance, true);
    assert.equal(capsIdle.supportsBackgroundInstance, true);
    assert.equal(capsIdle.canScanConnectedGame, false);
    assert.equal(capsIdle.hasConnectedGame, false);

    const capsConnected = buildHostCapabilities(SCOPE_CN, {
      isAndroid: false,
      hasPreviousSnapshot: false,
      store: {
        instances: [configuredIdle],
        getActiveInstance: () => configuredIdle,
        instanceConnectionStatus: { inst_cn: 'Connected' },
        selectedController: { inst_cn: 'Android' },
        projectInterface: pi,
        cachedAdbDevices: [],
        cachedWin32Windows: [],
      },
    });
    assert.equal(capsConnected.canScanConnectedGame, true);
    assert.equal(capsConnected.hasConnectedGame, true);
    assert.equal(capsConnected.hasAvailableBackgroundInstance, true);

    const legacyConnected = makeInstance({ controllerId: 'ctrl_1', savedDevice: undefined });
    const capsLegacy = buildHostCapabilities(SCOPE_CN, {
      isAndroid: false,
      hasPreviousSnapshot: false,
      store: {
        instances: [legacyConnected],
        getActiveInstance: () => legacyConnected,
        instanceConnectionStatus: {},
        selectedController: {},
        projectInterface: pi,
        cachedAdbDevices: [],
        cachedWin32Windows: [],
      },
    });
    assert.equal(capsLegacy.canScanConnectedGame, true);
    assert.equal(capsLegacy.hasConnectedGame, true);
    assert.equal(capsLegacy.hasAvailableBackgroundInstance, true);
  });
});

test('scan.propose maps account.coverage domain keys, colon-prefixed keys, and CN/EN labels to complete estimatedPages', async () => {
  const registry = new HostToolRegistry();
  const artifacts = new ArtifactStore();
  registerAccountAndMemoryTools(registry, {
    memoryStore: new AccountMemoryStore(),
    snapshotStore: new AccountSnapshotStore(),
  });
  const ctx = {
    scope: SCOPE_CN,
    sessionScope: 'chat' as const,
    artifacts,
    allowedTools: new Set(['scan.propose']),
  };

  // 1. Exact domain keys emitted by account.coverage
  const coverageRes = await registry.invoke(
    'scan.propose',
    {
      missingFields: [
        'inventory',
        'servants_detail',
        'servants_skill_list',
        'class_boards',
        'grand_boards',
        'craft_essences',
      ],
    },
    ctx,
  );
  assert.equal(coverageRes.status, 'ok');
  const coveragePages = (coverageRes.data as { pages: string[] }).pages;
  assert.equal(coveragePages.length, 5);
  assert(coveragePages.some((p) => p.includes('素材')));
  assert(coveragePages.some((p) => p.includes('从者')));
  assert(coveragePages.some((p) => p.includes('职阶星图')));
  assert(coveragePages.some((p) => p.includes('冠位星图')));
  assert(coveragePages.some((p) => p.includes('礼装')));

  // 2. CN/EN labels & equipment alias
  const labelRes = await registry.invoke(
    'scan.propose',
    {
      missingFields: ['素材持有列表', '从者练度', '职阶星图', 'equipment'],
    },
    ctx,
  );
  const labelPages = (labelRes.data as { pages: string[] }).pages;
  assert.equal(labelPages.length, 4);
  assert(labelPages.some((p) => p.includes('素材')));
  assert(labelPages.some((p) => p.includes('从者')));
  assert(labelPages.some((p) => p.includes('职阶星图')));
  assert(labelPages.some((p) => p.includes('礼装')));

  // 3. Colon-prefixed grand board key maps ONLY to grand board (not plain class board)
  const grandOnlyRes = await registry.invoke(
    'scan.propose',
    { missingFields: ['board:grand:saber'] },
    ctx,
  );
  const grandOnlyPages = (grandOnlyRes.data as { pages: string[] }).pages;
  assert.equal(grandOnlyPages.length, 1);
  assert(grandOnlyPages[0].includes('冠位星图'));
});

test('applyAccountScanWriteback preserves user-edited pending servant tiles and accumulates multi-effect class_boards rows', () => {
  const snapshots = new AccountSnapshotStore();
  const artifacts = new ArtifactStore();

  // 1. Live servant grid tile with entityId=null + user-supplied editedFieldsByRowKey
  const servantTileDraft = parseAccountScanReportPayload(
    {
      scope: 'servants',
      category: 'SERVANT_ROSTER',
      server: 'Cn',
      region: 'cn',
      stopReason: 'MAX_SCREENS_REACHED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 4,
      mutatingTapsEmitted: 0,
      swipesEmitted: 1,
      verifiedRows: [],
      pendingReviewRows: [
        {
          rowKey: 'svt_tile:r0:c0:lv120_120',
          entityId: null,
          displayName: 'servant_tile_r0_c0',
          confidence: 0.91,
          fields: { level: '120', maxLevel: '120', servantName: null },
        },
      ],
    },
    { runId: 'run_svt_tile_1', scope: SCOPE_CN },
  );
  assert.ok(servantTileDraft);
  const svtRes = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: servantTileDraft,
    acceptedPendingRowKeys: ['svt_tile:r0:c0:lv120_120'],
    editedFieldsByRowKey: {
      'svt_tile:r0:c0:lv120_120': { servantId: 704000, name: '摩根', skills: '10/10/10' },
    },
  });
  assert.equal(svtRes.ok, true);
  const savedSvt = snapshots.getOrCreate(SCOPE_CN).servants['scan_704000_svt_tile:r0:c0:lv120_120'];
  assert.ok(savedSvt, 'user-edited pending servant tile must be written to snap.servants');
  assert.equal(savedSvt.servantId, 704000);
  assert.equal(savedSvt.name, '摩根');
  assert.equal(savedSvt.level, 120);
  assert.deepEqual(savedSvt.skills, [10, 10, 10]);
  assert.equal(savedSvt.meta.manuallyCorrected, true);

  // 2. Live class_boards multi-effect-card report sharing boardKey="saber"
  const multiEffectDraft = parseAccountScanReportPayload(
    {
      scope: 'class_board',
      category: 'CLASS_BOARD',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 6,
      mutatingTapsEmitted: 0,
      swipesEmitted: 1,
      verifiedRows: [
        {
          rowKey: 'class_board:saber:effect_1',
          entityId: 'saber',
          displayName: '令咒激发',
          confidence: 0.95,
          fields: { boardKey: 'saber', effect: '令咒激发', score: '20', value: '20%', detail: '令咒激发 20%' },
        },
        {
          rowKey: 'class_board:saber:effect_2',
          entityId: 'saber',
          displayName: '额外攻击指令卡性能提升',
          confidence: 0.94,
          fields: { boardKey: 'saber', effect: '额外攻击指令卡性能提升', score: '20', value: '20%', detail: 'Extra 20%' },
        },
        {
          rowKey: 'class_board:saber:effect_3',
          entityId: 'saber',
          displayName: '迅指令卡威力提升',
          confidence: 0.93,
          fields: { boardKey: 'saber', effect: '迅指令卡威力提升', score: '8', value: '8%', detail: 'Quick 8%' },
        },
        {
          rowKey: 'class_board:saber:effect_4',
          entityId: 'saber',
          displayName: '暴击威力提升',
          confidence: 0.92,
          fields: { boardKey: 'saber', effect: '暴击威力提升', score: '5', value: '5%', detail: 'Crit 5%' },
        },
        {
          rowKey: 'class_board:saber:effect_5',
          entityId: 'saber',
          displayName: '宝具威力提升',
          confidence: 0.91,
          fields: { boardKey: 'saber', effect: '宝具威力提升', score: '2', value: '2%', detail: 'NP 2%' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_cb_effects_1', scope: SCOPE_CN },
  );
  assert.ok(multiEffectDraft);
  const cbEffectRes = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: multiEffectDraft,
  });
  assert.equal(cbEffectRes.ok, true);
  const saberBoard = snapshots.getOrCreate(SCOPE_CN).classBoards.saber;
  assert.ok(saberBoard);
  assert.equal(saberBoard.nodes.length, 5, 'all 5 effect rows must be accumulated in nodes');
  assert.equal(saberBoard.nodes[0].nodeId, 'class_board:saber:effect_1');
  assert.equal(saberBoard.nodes[0].status, 'enhanced');
  assert.equal(saberBoard.nodes[2].effectType, 'card_quick');
  assert.equal(saberBoard.nodes[2].bonusPercent, 8);
  assert.equal(saberBoard.nodes[4].effectType, 'np_damage');
  assert.equal(saberBoard.nodes[4].bonusPercent, 2);
  assert.equal(saberBoard.visibleTotalScore, 20, 'visibleTotalScore must not be clobbered by last smaller effect score');
  assert.equal(saberBoard.coverage, 'confirmed');
});

const SAMPLE_WIKI_INDEX: AccountScanCatalogIndex = {
  items: [
    { id: 6001, nameCn: '剑之辉石', nameTw: '劍之輝石', nameJp: '剣の輝石', nameEn: 'Gem of Saber', aliases: [], rarity: 1, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 1 },
    { id: 6002, nameCn: '弓之辉石', nameTw: '弓之輝石', nameJp: '弓の輝石', nameEn: 'Gem of Archer', aliases: [], rarity: 1, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 2 },
    { id: 6003, nameCn: '枪之辉石', nameTw: '槍之輝石', nameJp: '槍の輝石', nameEn: 'Gem of Lancer', aliases: [], rarity: 1, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 3 },
    { id: 6004, nameCn: '骑之辉石', nameTw: '騎之輝石', nameJp: '騎の輝石', nameEn: 'Gem of Rider', aliases: [], rarity: 1, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 4 },
    { id: 6005, nameCn: '术之辉石', nameTw: '術之輝石', nameJp: '術の輝石', nameEn: 'Gem of Caster', aliases: [], rarity: 1, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 5 },
    { id: 6006, nameCn: '杀之辉石', nameTw: '殺之輝石', nameJp: '殺の輝石', nameEn: 'Gem of Assassin', aliases: [], rarity: 1, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 6 },
    { id: 6007, nameCn: '狂之辉石', nameTw: '狂之輝石', nameJp: '狂の輝石', nameEn: 'Gem of Berserker', aliases: [], rarity: 1, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 7 },
    { id: 6106, nameCn: '杀之魔石', nameTw: '殺之魔石', nameJp: '殺の魔石', nameEn: 'Magic Gem of Assassin', aliases: [], rarity: 2, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 8 },
    { id: 6206, nameCn: '杀之秘石', nameTw: '殺之秘石', nameJp: '殺の秘石', nameEn: 'Secret Gem of Assassin', aliases: [], rarity: 3, itemType: 'skillLvUp', category: 'gem', icon: null, detail: '', priority: 9 },
    { id: 7006, nameCn: '杀阶银棋', nameTw: '殺階銀棋', nameJp: 'アサシンピース', nameEn: 'Assassin Piece', aliases: [], rarity: 2, itemType: 'tdLvUp', category: 'piece', icon: null, detail: '', priority: 10 },
    { id: 7106, nameCn: '杀阶金像', nameTw: '殺階金像', nameJp: 'アサシンモニュメント', nameEn: 'Assassin Monument', aliases: [], rarity: 3, itemType: 'tdLvUp', category: 'piece', icon: null, detail: '', priority: 11 },
    { id: 6502, nameCn: '英雄之证', nameTw: '英雄之證', nameJp: '英雄の証', nameEn: "Proof of Hero", aliases: [], rarity: 1, itemType: 'tdLvUp', category: 'material', icon: null, detail: '', priority: 12 },
    { id: 6516, nameCn: '凶骨', nameTw: '凶骨', nameJp: '凶骨', nameEn: 'Evil Bone', aliases: [], rarity: 1, itemType: 'tdLvUp', category: 'material', icon: null, detail: '', priority: 13 },
    { id: 6520, nameCn: '血之泪石', nameTw: '血之淚石', nameJp: '血の涙石', nameEn: 'Bloodstone Tear', aliases: [], rarity: 3, itemType: 'tdLvUp', category: 'material', icon: null, detail: '', priority: 14 },
    { id: 6517, nameCn: '蛮神心脏', nameTw: '蠻神心臟', nameJp: '蛮神の心臓', nameEn: 'Heart of the Foreign God', aliases: [], rarity: 3, itemType: 'tdLvUp', category: 'material', icon: null, detail: '', priority: 15 },
    { id: 2101, nameCn: '兽之足迹〔Saber〕', nameTw: '獸之足跡〔Saber〕', nameJp: '獣の足跡〔セイバー〕', nameEn: "Beast's Footprint (Saber)", aliases: [], rarity: 4, itemType: 'other', category: 'other', icon: null, detail: '', priority: 16 },
    { id: 60, nameCn: '星冠结晶〔Assassin〕', nameTw: '星冠結晶〔Assassin〕', nameJp: '星冠結晶〔アサシン〕', nameEn: 'Star Crown Crystal (Assassin)', aliases: [], rarity: 4, itemType: 'material', category: 'material', icon: null, detail: '', priority: 17 },
    { id: 79, nameCn: '回归沙漏〔额外职阶Ⅱ〕', nameTw: '回歸沙漏〔额外职阶Ⅱ〕', nameJp: '回帰の砂時計〔エクストラⅡ〕', nameEn: 'Return Hourglass (Extra II)', aliases: [], rarity: 4, itemType: 'other', category: 'other', icon: null, detail: '', priority: 18 },
  ],
  servants: [
    {
      id: 2800900,
      collectionNo: 441,
      nameCn: '堤丰·厄斐墨洛斯',
      nameTw: '堤豐·厄斐墨洛斯',
      nameJp: 'テュフォン・エフェメロス',
      nameEn: 'Typhon Ephemeros',
      aliases: ['提丰'],
      classId: 28,
      className: 'Pretender',
      rarity: 5,
      cost: 16,
      cards: [1, 1, 2, 2, 3],
      npCard: 2,
      npType: 'aoe',
      atkMax: 12000,
      hpMax: 14000,
      gender: 'female',
      attribute: 'earth',
      icon: null,
      classIcon: null,
      obtain: 'limited',
      svtType: 'normal',
      shardFile: 'svt_2800900.json',
    },
    {
      id: 504500,
      collectionNo: 284,
      nameCn: '阿尔托莉雅·卡斯特',
      nameTw: '阿爾托莉雅·卡斯特',
      nameJp: 'アルトリア・キャスター',
      nameEn: 'Altria Caster',
      aliases: ['术呆', 'c呆'],
      classId: 5,
      className: 'Caster',
      rarity: 5,
      cost: 16,
      cards: [1, 1, 1, 2, 3],
      npCard: 1,
      npType: 'support',
      atkMax: 10546,
      hpMax: 14506,
      gender: 'female',
      attribute: 'star',
      icon: null,
      classIcon: null,
      obtain: 'limited',
      svtType: 'normal',
      shardFile: 'svt_504500.json',
    },
  ],
  craftEssences: [
    {
      id: 9400340,
      collectionNo: 48,
      nameCn: '黑之圣杯',
      nameTw: '黑之聖杯',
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
      skillBrief: 'NP Damage +60% / +80%',
      shardFile: 'ce_9400340.json',
    },
  ],
};

test('P0 craft_essences scan parses cleanly, localizes CE name, writes to snap.craftEssences (NOT inventory), and preserves duplicates across re-scans', () => {
  const snapshots = new AccountSnapshotStore();
  const artifacts = new ArtifactStore();

  const ceDraft1 = parseAccountScanReportPayload(
    {
      scope: 'craft_essences',
      category: 'CRAFT_ESSENCE_LIST',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 4,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 6,
      mutatingTapsEmitted: 0,
      restoredFilterState: true,
      swipesEmitted: 3,
      verifiedRows: [
        {
          rowKey: 'ce:ce_9400340:lv100_100:mlbtrue#0',
          entityId: 'ce_9400340',
          displayName: '黒の聖杯',
          confidence: 0.96,
          fields: { ceId: '9400340', level: '100', maxLevel: '100', mlb: 'true', locked: 'true' },
        },
        {
          rowKey: 'ce:ce_9400340:lv20_20:mlbfalse#0',
          entityId: 'ce_9400340',
          displayName: '黒の聖杯',
          confidence: 0.94,
          fields: { ceId: '9400340', level: '20', maxLevel: '20', mlb: 'false', locked: 'false' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_ce_1', scope: SCOPE_CN },
  );
  assert.ok(ceDraft1);
  assert.equal(ceDraft1.scope, 'craft_essences');

  const res1 = applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: ceDraft1,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(res1.ok, true);

  const snap1 = snapshots.getOrCreate(SCOPE_CN);
  assert.equal(Object.keys(snap1.inventory).length, 0, 'craft_essences must NEVER write into inventory');
  assert.equal(snap1.coverageByDomain.craft_essences.state, 'confirmed');
  const ceCopies1 = Object.values(snap1.craftEssences).sort((a, b) => (b.level ?? 0) - (a.level ?? 0));
  assert.equal(ceCopies1.length, 2, 'must preserve both MLB and non-MLB copies of Black Grail');
  assert.equal(ceCopies1[0].ceId, 9400340);
  assert.equal(ceCopies1[0].name, '黑之圣杯');
  assert.equal(ceCopies1[0].level, 100);
  assert.equal(ceCopies1[0].mlb, true);
  assert.equal(ceCopies1[0].locked, true);
  assert.equal(ceCopies1[1].level, 20);
  assert.equal(ceCopies1[1].mlb, false);

  // Re-scanning after leveling copy #2 from Lv.20 -> Lv.35 must update existing copy #2 (NOT create a 3rd duplicate!)
  const ceDraft2 = parseAccountScanReportPayload(
    {
      scope: 'craft_essences',
      category: 'CRAFT_ESSENCE_LIST',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 4,
      mutatingTapsEmitted: 0,
      restoredFilterState: true,
      swipesEmitted: 1,
      verifiedRows: [
        {
          rowKey: 'ce:ce_9400340:lv100_100:mlbtrue#0',
          entityId: 'ce_9400340',
          displayName: '黒の聖杯',
          confidence: 0.96,
          fields: { ceId: '9400340', level: '100', maxLevel: '100', mlb: 'true', locked: 'true' },
        },
        {
          rowKey: 'ce:ce_9400340:lv35_40:mlbfalse#0',
          entityId: 'ce_9400340',
          displayName: '黒の聖杯',
          confidence: 0.95,
          fields: { ceId: '9400340', level: '35', maxLevel: '40', mlb: 'false', locked: 'false' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_ce_2', scope: SCOPE_CN },
  );
  assert.ok(ceDraft2);
  applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: ceDraft2,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  const ceCopies2 = Object.values(snapshots.getOrCreate(SCOPE_CN).craftEssences).sort(
    (a, b) => (b.level ?? 0) - (a.level ?? 0),
  );
  assert.equal(ceCopies2.length, 2, 're-scan must merge onto existing 2 copies instead of creating a 3rd');
  assert.equal(ceCopies2[1].level, 35);
});

test('P0 multi-pass servant scans merge level + skills + appendSkills + npLevel + bondLevel onto the same copy while preserving genuine duplicates', () => {
  const savedWrites: string[] = [];
  const snapshots = new AccountSnapshotStore({
    persistence: {
      loadNamespace: async () => null,
      saveNamespace: async (_scope, ns, payload) => {
        savedWrites.push(`${ns}:${payload.length}`);
      },
      deleteNamespace: async () => {},
    },
  });
  const artifacts = new ArtifactStore();

  // Pass 1: Roster (Lv.120 Typhon with raw JP manifest name + 2 distinct Castoria copies Lv.90 & Lv.70)
  const rosterDraft = parseAccountScanReportPayload(
    {
      scope: 'servants',
      category: 'SERVANT_ROSTER',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 3,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 4,
      mutatingTapsEmitted: 0,
      swipesEmitted: 2,
      verifiedRows: [
        {
          rowKey: 'svt:svt_2800900:lv120_120#0',
          entityId: 'svt_2800900',
          displayName: 'テュフォン・エフェメロス',
          confidence: 0.96,
          fields: { servantId: '2800900', level: '120', maxLevel: '120', locked: 'true' },
        },
        {
          rowKey: 'svt:svt_504500:lv90_90#0',
          entityId: 'svt_504500',
          displayName: 'アルトリア・キャスター',
          confidence: 0.97,
          fields: { servantId: '504500', level: '90', maxLevel: '90', locked: 'true' },
        },
        {
          rowKey: 'svt:svt_504500:lv70_70#0',
          entityId: 'svt_504500',
          displayName: 'アルトリア・キャスター',
          confidence: 0.95,
          fields: { servantId: '504500', level: '70', maxLevel: '70', locked: 'false' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_pass_1_roster', scope: SCOPE_CN },
  )!;
  assert.equal(
    applyAccountScanWriteback({
      snapshotStore: snapshots,
      artifacts,
      scope: SCOPE_CN,
      draft: rosterDraft,
      wikiIndex: SAMPLE_WIKI_INDEX,
      language: 'zh-CN',
    }).ok,
    true,
  );
  assert(savedWrites.length >= 1, 'mergePartialScan must persist snapshot updates');

  // Pass 2: Skill Enhance list (`servant_skills`)
  const skillDraft = parseAccountScanReportPayload(
    {
      scope: 'servant_skills',
      category: 'SKILL_ENHANCE_SERVANT_LIST',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 5,
      mutatingTapsEmitted: 0,
      swipesEmitted: 1,
      verifiedRows: [
        {
          rowKey: 'skill:2800900:10_10_10#0',
          entityId: 'svt_2800900',
          displayName: 'テュフォン・エフェメロス',
          confidence: 0.96,
          fields: { servantId: '2800900', level: '120', skills: '10/10/10' },
        },
        {
          rowKey: 'skill:504500:6_6_1#0',
          entityId: 'svt_504500',
          displayName: 'アルトリア・キャスター',
          confidence: 0.95,
          fields: { servantId: '504500', level: '70', skills: '6/6/-' },
        },
        {
          rowKey: 'skill:504500:10_10_10#0',
          entityId: 'svt_504500',
          displayName: 'アルトリア・キャスター',
          confidence: 0.97,
          fields: { servantId: '504500', level: '90', skills: '10/10/10' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_pass_2_skills', scope: SCOPE_CN },
  )!;
  assert.equal(skillDraft.scope, 'servant_skills');
  applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: skillDraft,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });

  // Pass 3: Append Skill Enhance list (`servant_append_skills`)
  const appendDraft = parseAccountScanReportPayload(
    {
      scope: 'servant_append_skills',
      category: 'APPEND_SKILL_ENHANCE_SERVANT_LIST',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 5,
      mutatingTapsEmitted: 0,
      swipesEmitted: 1,
      verifiedRows: [
        {
          rowKey: 'append:2800900#0',
          entityId: 'svt_2800900',
          displayName: 'テュフォン・エフェメロス',
          confidence: 0.96,
          fields: { servantId: '2800900', level: '120', appendSkills: '-/10/-/6/-' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_pass_3_append', scope: SCOPE_CN },
  )!;
  applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: appendDraft,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });

  // Pass 4: NP Enhance list (`servant_np`)
  const npDraft = parseAccountScanReportPayload(
    {
      scope: 'servant_np',
      category: 'NP_ENHANCE_SERVANT_LIST',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 5,
      mutatingTapsEmitted: 0,
      swipesEmitted: 1,
      verifiedRows: [
        {
          rowKey: 'np:2800900:np5#0',
          entityId: 'svt_2800900',
          displayName: 'テュフォン・エフェメロス',
          confidence: 0.97,
          fields: { servantId: '2800900', level: '120', npLevel: '5' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_pass_4_np', scope: SCOPE_CN },
  )!;
  applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: npDraft,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });

  // Pass 5: Bond Sort pass (`servant_bond`, no level field visible in bond sort!)
  const bondDraft = parseAccountScanReportPayload(
    {
      scope: 'servant_bond',
      category: 'SERVANT_BOND_LIST',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 7,
      mutatingTapsEmitted: 0,
      restoredFilterState: true,
      swipesEmitted: 1,
      verifiedRows: [
        {
          rowKey: 'bond:2800900:b15#0',
          entityId: 'svt_2800900',
          displayName: 'テュフォン・エフェメロス',
          confidence: 0.96,
          fields: { servantId: '2800900', bondLevel: '15', bondMax: '15' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_pass_5_bond', scope: SCOPE_CN },
  )!;
  applyAccountScanWriteback({
    snapshotStore: snapshots,
    artifacts,
    scope: SCOPE_CN,
    draft: bondDraft,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });

  const finalSnap = snapshots.getOrCreate(SCOPE_CN);
  const allServants = Object.values(finalSnap.servants);
  assert.equal(allServants.length, 3, 'must have exactly 1 Typhon + 2 Castorias (zero phantom duplicates)');

  const typhon = allServants.find((s) => s.servantId === 2800900)!;
  assert.ok(typhon);
  assert.equal(typhon.name, '堤丰·厄斐墨洛斯', 'must localize raw JP manifest name via wikiIndex');
  assert.equal(typhon.level, 120, 'bond pass without level must NOT clobber Lv.120');
  assert.equal(typhon.npLevel, 5);
  assert.equal(typhon.bondLevel, 15);
  assert.equal(typhon.locked, true);
  assert.deepEqual(typhon.skills, [10, 10, 10], 'later passes must NOT clobber active skills');
  assert.deepEqual(typhon.appendSkills, [0, 10, 0, 6, 0], 'locked append dashes map to 0, opened levels preserved');

  const castorias = allServants
    .filter((s) => s.servantId === 504500)
    .sort((a, b) => (b.level ?? 0) - (a.level ?? 0));
  assert.equal(castorias.length, 2);
  assert.equal(castorias[0].name, '阿尔托莉雅·卡斯特');
  assert.equal(castorias[0].level, 90);
  assert.deepEqual(castorias[0].skills, [10, 10, 10]);
  assert.equal(castorias[1].level, 70);
  assert.deepEqual(castorias[1].skills, [6, 6, 0]);
});

test('P0 Chaldea wikiIndex material resolver corrects single-char OCR typos (木之辉石 -> 术之辉石) without false positives on ambiguous noise', () => {
  // Visual-confusion tiebreaker resolves 木之辉石 -> 术之辉石 even with all 7 class gems present!
  const casterGem = resolveScannedMaterial({
    rawName: '木之辉石',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.ok(casterGem);
  assert.equal(casterGem.itemId, '6005');
  assert.equal(casterGem.displayName, '术之辉石');
  assert.equal(casterGem.matchType, 'fuzzy_ocr');
  assert.equal(casterGem.correctedFrom, '木之辉石');

  // Unique edit-distance-1 typo resolves cleanly
  const heroProof = resolveScannedMaterial({
    rawName: '英雄之正',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.ok(heroProof);
  assert.equal(heroProof.itemId, '6502');
  assert.equal(heroProof.displayName, '英雄之证');

  // JP material name resolves to standard numeric Chaldea itemId & localized zh-CN name
  const jpBone = resolveScannedMaterial({
    rawName: '英雄の証',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(jpBone?.itemId, '6502');
  assert.equal(jpBone?.displayName, '英雄之证');

  // Non-visual ambiguous noise among 7 class gems MUST return null (never guess!)
  const ambiguous = resolveScannedMaterial({
    rawName: '甲之辉石',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(ambiguous, null);

  // Bilibili FGO CN official renamed items (Assassin 暗->杀, 祸骨->凶骨, 绯之泪石->血之泪石, 蛮神心核->蛮神心脏)
  const cnAliases: Array<[string, string, string]> = [
    ['暗之辉石', '6006', '杀之辉石'],
    ['暗之魔石', '6106', '杀之魔石'],
    ['暗之秘石', '6206', '杀之秘石'],
    ['暗阶银棋', '7006', '杀阶银棋'],
    ['暗阶金像', '7106', '杀阶金像'],
    ['祸骨', '6516', '凶骨'],
    ['绯之泪石', '6520', '血之泪石'],
    ['蛮神心核', '6517', '蛮神心脏'],
  ];
  for (const [rawName, expectedId, expectedName] of cnAliases) {
    const res = resolveScannedMaterial({
      rawName,
      wikiIndex: SAMPLE_WIKI_INDEX,
      language: 'zh-CN',
    });
    assert.ok(res, `Bilibili CN alias "${rawName}" must resolve`);
    assert.equal(res.itemId, expectedId);
    assert.equal(res.displayName, expectedName);
  }

  // Fuzzy OCR typo on Bilibili CN alias (暗之挥石 -> 暗之辉石 -> 6006 杀之辉石)
  const fuzzyCnAlias = resolveScannedMaterial({
    rawName: '暗之挥石',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(fuzzyCnAlias?.itemId, '6006');
  assert.equal(fuzzyCnAlias?.displayName, '杀之辉石');

  // Mismatched OCR brackets & Bilibili CN class tags (`兽之足迹【剑士]` -> `2101`, `星冠结晶【暗匿者】` -> `60`, `回归沙漏【特殊职阶2】` -> `79`)
  const mismatchedBrackets = resolveScannedMaterial({
    rawName: '兽之足迹【剑士]',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(mismatchedBrackets?.itemId, '2101');
  assert.equal(mismatchedBrackets?.displayName, '兽之足迹〔Saber〕');

  const starCrystalAssassin = resolveScannedMaterial({
    rawName: '星冠结晶【暗匿者】',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(starCrystalAssassin?.itemId, '60');

  const hourglassExtra2 = resolveScannedMaterial({
    rawName: '回归沙漏【特殊职阶2】',
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(hourglassExtra2?.itemId, '79');

  // End-to-end materials writeback writes canonical numeric Chaldea itemIds ("6005", "6502")
  const snapshots = new AccountSnapshotStore();
  const matDraft = parseAccountScanReportPayload(
    {
      scope: 'materials',
      category: 'INVENTORY_MATERIALS',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 2,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 3,
      mutatingTapsEmitted: 0,
      swipesEmitted: 1,
      verifiedRows: [
        {
          rowKey: 'mat:木之辉石',
          entityId: '木之辉石',
          displayName: '木之辉石',
          confidence: 0.93,
          fields: { count: '412' },
        },
        {
          rowKey: 'mat:英雄の証',
          entityId: '英雄の証',
          displayName: '英雄の証',
          confidence: 0.96,
          fields: { count: '1280' },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_mat_ocr_fix', scope: SCOPE_CN },
  )!;
  applyAccountScanWriteback({
    snapshotStore: snapshots,
    scope: SCOPE_CN,
    draft: matDraft,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  const inv = snapshots.getOrCreate(SCOPE_CN).inventory;
  assert.equal(inv['6005']?.name, '术之辉石');
  assert.equal(inv['6005']?.quantity, 412);
  assert.equal(inv['6502']?.name, '英雄之证');
  assert.equal(inv['6502']?.quantity, 1280);

  // User-edited pending material in AccountScanReviewCard must cleanly update even a previously manually-corrected item
  snapshots.applyManualCorrection({
    scope: SCOPE_CN,
    entityType: 'inventory',
    entityKey: '6005',
    patch: { quantity: 400, name: '术之辉石' },
  });
  const pendingMatDraft = parseAccountScanReportPayload(
    {
      scope: 'materials',
      category: 'INVENTORY_MATERIALS',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_WITH_PENDING_REVIEW',
      scannedScreens: 1,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 2,
      mutatingTapsEmitted: 0,
      swipesEmitted: 0,
      verifiedRows: [],
      pendingReviewRows: [
        {
          rowKey: 'mat:木之辉石',
          entityId: '木之辉石',
          displayName: '木之辉石',
          confidence: 0.62,
          fields: { count: '405' },
        },
      ],
    },
    { runId: 'run_mat_manual_edit', scope: SCOPE_CN },
  )!;
  const editRes = applyAccountScanWriteback({
    snapshotStore: snapshots,
    scope: SCOPE_CN,
    draft: pendingMatDraft,
    acceptedPendingRowKeys: ['mat:木之辉石'],
    editedFieldsByRowKey: { 'mat:木之辉石': { quantity: 15 } },
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(editRes.ok, true);
  assert.equal(
    snapshots.getOrCreate(SCOPE_CN).inventory['6005']?.quantity,
    15,
    'explicit user edit in AccountScanReviewCard must update previously manually-corrected inventory item',
  );
  assert.equal(
    snapshots.getOrCreate(SCOPE_CN).reviewQueue.filter((r) => !r.resolved).length,
    0,
    'explicit user edit must not be blocked into reviewQueue',
  );
});

test('P0 9-class Class Board + Grand Class Board Path B split (boardKind class vs grand) & Grand Graph servant writeback preserve nodes across all 9 classes', () => {
  const snapshots = new AccountSnapshotStore();
  const all9 = ['saber', 'archer', 'lancer', 'rider', 'caster', 'assassin', 'berserker', 'extra1', 'extra2'];

  // Path B modal emits both silver class score cards (`boardKind: "class"`) and gold grand score cards (`boardKind: "grand"`) across all 9 classes
  const pathBDraft = parseAccountScanReportPayload(
    {
      scope: 'class_board',
      category: 'CLASS_BOARD',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 18,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 12,
      mutatingTapsEmitted: 0,
      swipesEmitted: 9,
      verifiedRows: [
        ...all9.map((cls) => ({
          rowKey: `class_board:${cls}:np_up`,
          entityId: cls,
          displayName: '宝具威力提升',
          confidence: 0.95,
          fields: {
            boardKey: cls,
            boardKind: 'class',
            effect: '宝具威力提升',
            value: '10%',
            score: '10',
          },
        })),
        {
          rowKey: 'grand_board:saber:extra_card',
          entityId: 'saber',
          displayName: '额外攻击指令卡性能提升',
          confidence: 0.95,
          fields: {
            boardKey: 'saber',
            boardKind: 'grand',
            effect: '额外攻击指令卡性能提升',
            value: '153.2%',
            score: '153',
          },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_cb_all9', scope: SCOPE_CN },
  )!;

  applyAccountScanWriteback({
    snapshotStore: snapshots,
    scope: SCOPE_CN,
    draft: pathBDraft,
  });

  // Follow-up Grand Graph (`冠位编队`) scan attaches Grand Servant IDs & levels without wiping gold grand score nodes
  const grandOverviewDraft = parseAccountScanReportPayload(
    {
      scope: 'grand_class_board',
      category: 'GRAND_CLASS_BOARD',
      server: 'Cn',
      region: 'cn',
      stopReason: 'COMPLETED_VERIFIED',
      scannedScreens: 1,
      readOnlyEnforced: true,
      tapsEmitted: 0,
      navigationTapsEmitted: 4,
      mutatingTapsEmitted: 0,
      swipesEmitted: 0,
      verifiedRows: [
        {
          rowKey: 'grand_board:saber',
          entityId: 'saber',
          displayName: '剑士',
          confidence: 0.96,
          fields: {
            boardKey: 'saber',
            boardKind: 'grand',
            grandServantId: '100100',
            level: '120',
            score: '1',
          },
        },
        {
          rowKey: 'grand_board:extra2',
          entityId: 'extra2',
          displayName: '越兽',
          confidence: 0.96,
          fields: {
            boardKey: 'extra2',
            boardKind: 'grand',
            grandServantId: '2800900',
            level: '120',
            score: '1',
          },
        },
      ],
      pendingReviewRows: [],
    },
    { runId: 'run_grand_overview', scope: SCOPE_CN },
  )!;

  applyAccountScanWriteback({
    snapshotStore: snapshots,
    scope: SCOPE_CN,
    draft: grandOverviewDraft,
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });

  const snap = snapshots.getOrCreate(SCOPE_CN);
  for (const cls of all9) {
    assert.ok(snap.classBoards[cls], `classBoards.${cls} must be populated`);
    assert.equal(snap.classBoards[cls].nodes.length, 1);
    assert.equal(snap.classBoards[cls].nodes[0].effectType, 'np_damage');
    assert.equal(snap.classBoards[cls].nodes[0].bonusPercent, 10);
    assert.equal(snap.classBoards[cls].nodes[0].status, 'enhanced');
  }
  assert.equal(snap.grandClassBoards.saber?.grandServantId, 100100);
  assert.equal(snap.grandClassBoards.saber?.grandServantLevel, 120);
  assert.equal(
    snap.grandClassBoards.saber?.nodes.length,
    1,
    'grand overview writeback must preserve previously scanned gold Grand Score effect nodes',
  );
  assert.equal(snap.grandClassBoards.extra2?.grandServantId, 2800900);

  // Verify row display enrichment localizes Grand Servant and marks unidentified tiles cleanly
  const displayTyphon = resolveAccountScanRowForDisplay({
    scope: 'servants',
    row: {
      rowKey: 'svt:2800900',
      entityId: 2800900,
      displayName: 'テュフォン・エフェメロス',
      confidence: 0.96,
      fields: { servantId: '2800900', level: '120', npLevel: '5', bondLevel: '15', skills: '10/10/10', appendSkills: '-/10/-/6/-' },
    },
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'en-US',
  });
  assert.equal(displayTyphon.displayName, 'Typhon Ephemeros');
  assert.equal(displayTyphon.badges.level, 120);
  assert.equal(displayTyphon.badges.npLevel, 5);
  assert.equal(displayTyphon.badges.bondLevel, 15);
  assert.equal(displayTyphon.badges.skills, '10/10/10');
  assert.equal(displayTyphon.badges.appendSkills, '-/10/-/6/-');
  assert.equal(displayTyphon.isUnidentifiedTile, false);

  const displayUnidentified = resolveAccountScanRowForDisplay({
    scope: 'servants',
    row: {
      rowKey: 'svt_tile:r0:c0:lv100_100',
      entityId: null,
      displayName: 'servant_tile_r0_c0',
      confidence: 0.35,
      fields: { level: '100', servantName: null, visionStatus: 'truncated' },
    },
    wikiIndex: SAMPLE_WIKI_INDEX,
    language: 'zh-CN',
  });
  assert.equal(displayUnidentified.isUnidentifiedTile, true);
});
