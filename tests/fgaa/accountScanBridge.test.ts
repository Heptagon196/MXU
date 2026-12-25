import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
  AccountScanReviewStore,
  applyAccountScanWriteback,
  buildAccountScanPipelineTasks,
  buildAccountScanTaskParams,
  deriveAccountScanScopesFromInteraction,
  isAccountScanReadOnlySafe,
  normalizeKotlinScanScope,
  parseAccountScanReportPayload,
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
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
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
  assert.equal(normalizeKotlinScanScope('class_boards'), 'class_board');
  assert.equal(normalizeKotlinScanScope('grand_class_boards'), 'grand_class_board');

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
  assert.equal(jpParam.launcher.maxScreens, 80);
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
  assert.deepEqual(customBoardsOption, ['class_boards', 'grand_class_boards']);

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
  assert.equal(saberBoard.nodes[0].status, 'unlocked');
  assert.equal(saberBoard.nodes[2].effectType, 'card_quick');
  assert.equal(saberBoard.nodes[2].bonusPercent, 8);
  assert.equal(saberBoard.nodes[4].effectType, 'np_damage');
  assert.equal(saberBoard.nodes[4].bonusPercent, 2);
  assert.equal(saberBoard.visibleTotalScore, 20, 'visibleTotalScore must not be clobbered by last smaller effect score');
  assert.equal(saberBoard.coverage, 'confirmed');
});
