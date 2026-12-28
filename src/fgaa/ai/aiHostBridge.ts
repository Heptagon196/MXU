import { invoke } from '@tauri-apps/api/core';
import { getInterfaceLangKey } from '@/i18n';
import { maaService } from '@/services/maaService';
import { isTauri } from '@/utils/paths';
import { useAppStore } from '@/stores/appStore';
import { getCurrentControllerAndResource } from '@/stores/helpers';
import type { AppState } from '@/stores/types';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import {
  normalizeAgentConfigs,
  type Instance,
  type SchedulePolicy,
} from '@/types/interface';
import type { ControllerConfig, TaskConfig } from '@/types/maa';
import {
  buildDesktopWindowControllerConfig,
  findMatchingAdbDevice,
  getDesktopWindowFilters,
  isDesktopWindowControllerType,
} from '@/utils/controller';
import { getControllerDisplayOptions } from '@/utils/controllerDisplay';
import { buildPiEnvVars } from '@/utils/piEnv';
import { computeResourcePaths } from '@/utils/resourcePath';
import {
  startGlobalCallbackListener,
  waitForCtrlResult,
  waitForResResult,
} from '@/components/connection/callbackCache';
import { useShellNavigationStore } from '../shellNavigationStore';
import {
  useChaldeaDataStore,
  type WikiIndexSection,
} from '../chaldea/chaldeaDataStore';
import {
  subscribeNavigationCatalog,
  useNavigationCatalogStore,
} from '../navigation/navigationCatalogStore';
import { notifySyncDirty } from '../sync/syncCoordinator';
import { useBattleStore } from '../battleStore';
import { useBattleCollectionsStore } from '../ugc/battleCollectionsStore';
import {
  syncExternalSkillsToCatalog,
  ugcGetSettings,
  ugcListDiscussions,
  ugcLoadDiscussion,
} from '../ugc/ugcBridge';
import type { OnlinePartyMeta } from '../ugc/types';
import {
  AccountScanReviewStore,
  buildAccountScanPipelineTasks,
  type AccountScanDraft,
  type AccountScanScope,
  type AccountScanTaskParamPayload,
} from './accountScanBridge';
import type { RuntimeRun } from '../runtimeEvents';
import { resolveActiveProfileScope } from './profileScopeResolver';
import {
  buildPublicTeamRecordFromBattleEntry,
  setDefaultCommunityTeamsProvider,
  type CommunityTeamsProvider,
  type PublicTeamRecord,
} from './battleGenerationAndTuning';
import { sharedAiPersistence, sharedLongTaskCenter } from './longTaskCenterSingleton';
import { tai } from './aiLocaleText';
import { ArtifactStore } from './artifactStore';
import { ChatSessionStore } from './chatSessionStore';
import {
  notifyReclaimGuardChange,
  registerActiveAiStreamProbe,
  registerMemoryTrimHandler,
} from '@/utils/memoryTrim';
import {
  aiRegionToChaldeaRegion,
  createLiveChaldeaDataProvider,
  type ServantGrowthTable,
} from './chaldeaDataAdapter';
import { createFgaaAiRuntime, type FgaaAiRuntimeBundle } from './createFgaaAiRuntime';
import type { WikiIndexProvider } from './wikiFilterTools';
import { IncidentRecorder } from './incidentRecorder';
import { HostInteractionManager, type DeviceCapabilityContext } from './interactionTools';
import { LongTermPlanStore, type EventScheduleItem } from './longTermPlanner';
import type { PlannerDataset, SchedulePolicyAdapter } from './plannerTools';
import { SandboxWorkspaceManager } from './sandboxWorkspace';
import type { RecoveryTrigger } from './taskScheduler';
import { chaldeaSearchTeams } from '../laplace/laplaceWorkerClient';
import type { DecodedTeamSummary } from '../laplace/types';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiConnectionTestResult,
  type AiHostConfig,
  type AiListModelsResult,
  type AiRegion,
  type AiRuntimeCapabilities,
  type AiUsageAccumulator,
  type ProfileScope,
} from './types';

let fallbackConfig: AiHostConfig = structuredClone(DEFAULT_AI_HOST_CONFIG);
let latestConfig: AiHostConfig = structuredClone(DEFAULT_AI_HOST_CONFIG);
let cachedCapabilities: AiRuntimeCapabilities | null = null;
const configListeners = new Set<(config: AiHostConfig) => void>();

function publishAiConfig(next: AiHostConfig): AiHostConfig {
  latestConfig = structuredClone(next);
  for (const listener of configListeners) {
    try {
      listener(structuredClone(latestConfig));
    } catch {
      // Ignore subscriber errors.
    }
  }
  return structuredClone(latestConfig);
}

export function getCachedAiHostConfig(): AiHostConfig {
  return structuredClone(latestConfig);
}

export function subscribeAiHostConfig(listener: (config: AiHostConfig) => void): () => void {
  configListeners.add(listener);
  return () => {
    configListeners.delete(listener);
  };
}

export { sharedAiPersistence, sharedLongTaskCenter };
export const sharedArtifactStore = new ArtifactStore();
export const sharedSandboxManager = new SandboxWorkspaceManager();
export const sharedPlanStore = new LongTermPlanStore({ persistence: sharedAiPersistence });
export const sharedIncidentRecorder = new IncidentRecorder();
export const sharedInteractionManager = new HostInteractionManager({
  persistence: sharedAiPersistence,
});
export const sharedChatSessionStore = new ChatSessionStore({
  persistence: sharedAiPersistence,
});
export const sharedAccountScanReviewStore = new AccountScanReviewStore();

registerActiveAiStreamProbe(() => sharedChatSessionStore.hasActiveStreams());
let lastReportedAiStreamActive = sharedChatSessionStore.hasActiveStreams();
sharedChatSessionStore.subscribe(() => {
  const nextActive = sharedChatSessionStore.hasActiveStreams();
  if (nextActive !== lastReportedAiStreamActive) {
    lastReportedAiStreamActive = nextActive;
    notifyReclaimGuardChange();
  }
});
registerMemoryTrimHandler(({ android, battleRunning }) => {
  sharedArtifactStore.trim(android || battleRunning ? 32 : 64);
  const store = useAppStore.getState();
  const { scope } = resolveActiveProfileScope({
    instances: store.instances,
    activeInstanceId: store.activeInstanceId,
  });
  sharedChatSessionStore.trimMemory({
    keepScope: scope,
    maxTotalPreviewBytes: 0,
    maxSessions: android || battleRunning ? 24 : 48,
  });
});

export interface ChaldeaLocalReadinessPayload {
  ready: boolean;
  dataDir?: string | null;
  servantCount: number;
  ceCount: number;
  itemCount: number;
  version?: string | null;
}

const READINESS_CACHE_TTL_MS = 30_000;
let cachedLocalReadiness: {
  probedAtMs: number;
  downloaded: boolean;
  stale: boolean;
  updatedAt?: string;
} | null = null;

export function invalidateChaldeaLocalReadinessCache(): void {
  cachedLocalReadiness = null;
}

/**
 * Probes actual disk-backed Chaldea readiness when `useShellNavigationStore.chaldeaData`
 * is not yet `'ready'` (e.g. user skipped splash screen), calling `chaldea_get_local_readiness`
 * with safe fallback to `chaldea_query_catalog` so cold-start tools never falsely fail with
 * `CHALDEA_NOT_DOWNLOADED` when local data is on disk.
 */
export async function probeChaldeaLocalReadiness(deps?: {
  getShellData?: () => { readyOnce: boolean; phase: string };
  isTauriEnv?: () => boolean;
  invokeFn?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  bypassCache?: boolean;
}): Promise<{ downloaded: boolean; stale: boolean; updatedAt?: string }> {
  const shellData = deps?.getShellData
    ? deps.getShellData()
    : useShellNavigationStore.getState().chaldeaData;
  if (shellData.readyOnce || shellData.phase === 'ready') {
    return { downloaded: true, stale: false };
  }

  if (
    !deps?.bypassCache &&
    !deps?.invokeFn &&
    cachedLocalReadiness &&
    Date.now() - cachedLocalReadiness.probedAtMs < READINESS_CACHE_TTL_MS
  ) {
    return {
      downloaded: cachedLocalReadiness.downloaded,
      stale: cachedLocalReadiness.stale,
      ...(cachedLocalReadiness.updatedAt ? { updatedAt: cachedLocalReadiness.updatedAt } : {}),
    };
  }

  const inTauri = deps?.isTauriEnv ? deps.isTauriEnv() : isTauri();
  const invoker = deps?.invokeFn ?? invoke;

  if (inTauri) {
    try {
      const readiness = await invoker<ChaldeaLocalReadinessPayload>('chaldea_get_local_readiness');
      if (readiness && (readiness.ready || readiness.servantCount > 0)) {
        const result = {
          downloaded: true,
          stale: false,
          ...(readiness.version ? { updatedAt: readiness.version } : {}),
        };
        if (!deps?.invokeFn) {
          cachedLocalReadiness = { probedAtMs: Date.now(), ...result };
        }
        return result;
      }
      if (readiness && readiness.ready === false && readiness.servantCount === 0) {
        const result = {
          downloaded: false,
          stale: shellData.phase === 'offline' || shellData.phase === 'error',
        };
        if (!deps?.invokeFn) {
          cachedLocalReadiness = { probedAtMs: Date.now(), ...result };
        }
        return result;
      }
    } catch {
      // Fall back to direct catalog probe on older hosts or mock environments.
    }

    try {
      const catalogRes = await invoker<{ entries?: unknown[] }>('chaldea_query_catalog', {
        query: { kind: 'servant', region: 'cn', limit: 1 },
      });
      if (Array.isArray(catalogRes?.entries) && catalogRes.entries.length > 0) {
        const result = { downloaded: true, stale: false };
        if (!deps?.invokeFn) {
          cachedLocalReadiness = { probedAtMs: Date.now(), ...result };
        }
        return result;
      }
    } catch {
      // Confirmed unavailable on disk.
    }
  }

  return {
    downloaded: false,
    stale: shellData.phase === 'offline' || shellData.phase === 'error',
  };
}

export interface TriggerLiveAccountScanParams {
  scope?: AccountScanScope;
  scopes?: readonly AccountScanScope[];
  region: AiRegion;
  maxScreens?: number;
  launchGame?: boolean;
  autoNavigate?: boolean;
  instanceId?: string;
  gamePackage?: string;
}

export interface TriggerLiveAccountScanResult {
  ok: boolean;
  taskParam: AccountScanTaskParamPayload;
  taskParams: AccountScanTaskParamPayload[];
  tasks: TaskConfig[];
  taskIds?: number[];
  instanceId?: string;
  instanceName?: string;
  reason?: string;
}

export interface TriggerLiveAccountScanDeps {
  isTauriEnv?: () => boolean;
  getAppState?: () => Pick<
    AppState,
    | 'instances'
    | 'getActiveInstance'
    | 'projectInterface'
    | 'selectedController'
    | 'selectedResource'
    | 'instanceConnectionStatus'
    | 'instanceResourceLoaded'
    | 'cachedAdbDevices'
    | 'cachedWin32Windows'
    | 'basePath'
    | 'tcpCompatMode'
    | 'language'
    | 'interfaceTranslations'
    | 'maaVersion'
    | 'updateInstance'
    | 'setInstanceConnectionStatus'
    | 'setInstanceResourceLoaded'
    | 'setInstanceTaskStatus'
    | 'registerTaskIdName'
    | 'registerEntryTaskName'
  >;
  maa?: Pick<
    typeof maaService,
    | 'createInstance'
    | 'getInstanceState'
    | 'findAdbDevices'
    | 'findWin32Windows'
    | 'connectController'
    | 'loadResource'
    | 'startTasks'
  >;
  startCallbackListener?: () => Promise<void>;
  waitForCtrl?: (ctrlId: number) => Promise<'succeeded' | 'failed'>;
  waitForRes?: (resId: number, timeoutMs?: number) => Promise<'succeeded' | 'failed'>;
}

function isInstanceConnected(
  store: Pick<AppState, 'instanceConnectionStatus'>,
  inst: Instance | undefined | null,
): boolean {
  if (!inst) return false;
  return store.instanceConnectionStatus[inst.id] === 'Connected' || Boolean(inst.controllerId);
}

function hasConfiguredControllerInstance(
  inst: Instance,
  store: Pick<
    AppState,
    | 'instanceConnectionStatus'
    | 'selectedController'
    | 'projectInterface'
    | 'cachedAdbDevices'
    | 'cachedWin32Windows'
  >,
): boolean {
  if (isInstanceConnected(store, inst)) return true;
  const sd = inst.savedDevice;
  if (
    sd &&
    Boolean(
      sd.adbDeviceAddress ||
        sd.adbDeviceName ||
        sd.windowName ||
        sd.playcoverAddress ||
        sd.iosUdid ||
        sd.wlrSocketPath ||
        sd.harmonyos ||
        sd.browser,
    )
  ) {
    return true;
  }
  const ctrlName =
    store.selectedController[inst.id] ||
    inst.controllerName ||
    store.projectInterface?.controller[0]?.name;
  const ctrlDef = store.projectInterface?.controller.find((c) => c.name === ctrlName);
  if (ctrlDef?.type === 'Adb') {
    return Boolean(
      inst.controllerName ||
        store.selectedController[inst.id] ||
        store.cachedAdbDevices.length > 0,
    );
  }
  if (
    ctrlDef?.type === 'Win32' ||
    ctrlDef?.type === 'Win32ChildSession'
  ) {
    return Boolean(
      inst.controllerName ||
        store.selectedController[inst.id] ||
        store.cachedWin32Windows.length > 0,
    );
  }
  return false;
}

/**
 * Triggers strictly read-only `FGAA_AccountScan` (plus optional `FGAA_StartGame`) pipeline tasks
 * via real `maaService.startTasks(...)`, ensuring controller connection and resource loading.
 */
export async function triggerLiveAccountScan(
  params: TriggerLiveAccountScanParams,
  deps?: TriggerLiveAccountScanDeps,
): Promise<TriggerLiveAccountScanResult> {
  const requestedScopes: AccountScanScope[] =
    params.scopes && params.scopes.length > 0
      ? [...params.scopes]
      : [params.scope ?? 'materials'];
  const { tasks, taskParams } = buildAccountScanPipelineTasks({
    scopes: requestedScopes,
    region: params.region,
    maxScreens: params.maxScreens,
    autoNavigate: params.autoNavigate ?? true,
    launchGame: Boolean(params.launchGame),
    gamePackage: params.gamePackage,
  });
  const primaryTaskParam = taskParams[0];

  const inTauri = deps?.isTauriEnv ? deps.isTauriEnv() : isTauri();
  if (!inTauri) {
    return {
      ok: false,
      taskParam: primaryTaskParam,
      taskParams,
      tasks,
      reason: 'HOST_REQUIRED: AccountScan requires desktop or Android native host',
    };
  }

  const store = deps?.getAppState ? deps.getAppState() : useAppStore.getState();
  const maa = deps?.maa ?? maaService;
  const startCb = deps?.startCallbackListener ?? startGlobalCallbackListener;
  const waitCtrl = deps?.waitForCtrl ?? waitForCtrlResult;
  const waitRes = deps?.waitForRes ?? waitForResResult;

  const activeOrFirst = store.getActiveInstance() ?? store.instances[0];
  let target: Instance | undefined =
    (params.instanceId ? store.instances.find((i) => i.id === params.instanceId) : undefined) ??
    undefined;
  if (!target && params.launchGame) {
    target =
      store.instances.find(
        (i) => !i.isRunning && hasConfiguredControllerInstance(i, store),
      ) ?? activeOrFirst;
  } else if (!target) {
    target =
      (activeOrFirst && isInstanceConnected(store, activeOrFirst) ? activeOrFirst : undefined) ??
      store.instances.find((i) => isInstanceConnected(store, i)) ??
      activeOrFirst;
  }

  if (!target) {
    return {
      ok: false,
      taskParam: primaryTaskParam,
      taskParams,
      tasks,
      reason: 'DEVICE_NOT_CONNECTED: No configured instance found for read-only AccountScan',
    };
  }

  if (target.isRunning) {
    return {
      ok: false,
      taskParam: primaryTaskParam,
      taskParams,
      tasks,
      instanceId: target.id,
      instanceName: target.name,
      reason: `INSTANCE_BUSY: Instance "${target.name}" is currently running another task`,
    };
  }

  const pi = store.projectInterface;
  const { controllerName, resourceName } = getCurrentControllerAndResource(
    {
      projectInterface: pi,
      instances: store.instances,
      selectedController: store.selectedController,
      selectedResource: store.selectedResource,
    },
    target.id,
  );
  const controller = pi?.controller.find((c) => c.name === controllerName);
  const resource = pi?.resource.find((r) => r.name === resourceName);

  try {
    let backendState = await maa.getInstanceState(target.id);
    let createdFreshInstance = false;
    if (!backendState) {
      await maa.createInstance(target.id);
      createdFreshInstance = true;
      backendState = await maa.getInstanceState(target.id);
    }
    const alreadyConnected =
      !createdFreshInstance &&
      (backendState?.connectionStatus === 'Connected' ||
        (backendState == null && isInstanceConnected(store, target)));

    if (!alreadyConnected) {
      let config: ControllerConfig | undefined;
      if (controller?.type === 'Adb' || (!controller && target.savedDevice?.adbDeviceAddress)) {
        const devices = await maa.findAdbDevices();
        const matched =
          target.savedDevice &&
          (target.savedDevice.adbDeviceAddress || target.savedDevice.adbDeviceName)
            ? findMatchingAdbDevice(devices, target.savedDevice)
            : devices.length === 1
              ? devices[0]
              : undefined;
        if (matched) {
          config = {
            type: 'Adb',
            adb_path: matched.adb_path,
            address: matched.address,
            screencap_methods: matched.screencap_methods,
            input_methods: matched.input_methods,
            config: matched.config,
            ...(controller ? getControllerDisplayOptions(controller) : {}),
          };
        }
      } else if (
        controller &&
        isDesktopWindowControllerType(controller.type) &&
        target.savedDevice?.windowName
      ) {
        const { classRegex, titleRegex } = getDesktopWindowFilters(controller);
        const windows = await maa.findWin32Windows(classRegex, titleRegex);
        const matchedWindow = windows.find((w) => w.window_name === target.savedDevice?.windowName);
        if (matchedWindow) {
          config = buildDesktopWindowControllerConfig(controller, matchedWindow.handle) ?? undefined;
        }
      }

      if (!config) {
        return {
          ok: false,
          taskParam: primaryTaskParam,
          taskParams,
          tasks,
          instanceId: target.id,
          instanceName: target.name,
          reason: 'DEVICE_NOT_CONNECTED: Connect a game device before starting read-only AccountScan',
        };
      }

      await startCb();
      const ctrlId = await maa.connectController(target.id, config);
      const ctrlOutcome = await waitCtrl(ctrlId);
      if (ctrlOutcome !== 'succeeded') {
        return {
          ok: false,
          taskParam: primaryTaskParam,
          taskParams,
          tasks,
          instanceId: target.id,
          instanceName: target.name,
          reason: 'CONTROLLER_CONNECT_FAILED: Failed to connect configured device for AccountScan',
        };
      }
      store.setInstanceConnectionStatus(target.id, 'Connected');
      backendState = await maa.getInstanceState(target.id);
    }

    const isResourceLoaded = backendState
      ? backendState.resourceLoaded
      : (store.instanceResourceLoaded[target.id] ?? false);

    if (!isResourceLoaded && resource && store.basePath) {
      await startCb();
      const resourcePaths = computeResourcePaths(resource, controller, store.basePath);
      const resIds = await maa.loadResource(target.id, resourcePaths);
      const resOutcomes = await Promise.all(resIds.map((resId) => waitRes(resId, 60_000)));
      if (!resOutcomes.every((r) => r === 'succeeded')) {
        return {
          ok: false,
          taskParam: primaryTaskParam,
          taskParams,
          tasks,
          instanceId: target.id,
          instanceName: target.name,
          reason: 'RESOURCE_LOAD_FAILED: Failed to load MaaFramework resources before AccountScan',
        };
      }
      store.setInstanceResourceLoaded(target.id, true);
    }

    const agentConfigs = normalizeAgentConfigs(pi?.agent);
    const langKey = getInterfaceLangKey(store.language);
    const translations = store.interfaceTranslations[langKey];
    const piEnvs = agentConfigs?.length
      ? buildPiEnvVars({
          projectInterface: pi,
          controllerName,
          resourceName,
          translations,
          language: store.language,
          maaVersion: store.maaVersion,
        })
      : undefined;

    await startCb();
    store.updateInstance(target.id, { isRunning: true });
    store.setInstanceTaskStatus(target.id, 'Running');

    tasks.forEach((task) => {
      store.registerEntryTaskName(task.entry, task.task_name ?? task.entry);
    });

    const taskIds = await maa.startTasks(
      target.id,
      tasks,
      agentConfigs,
      store.basePath,
      store.tcpCompatMode,
      piEnvs,
      {
        name: controllerName,
        type: controller?.type,
      },
    );

    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      store.updateInstance(target.id, { isRunning: false });
      store.setInstanceTaskStatus(target.id, 'Failed');
      return {
        ok: false,
        taskParam: primaryTaskParam,
        taskParams,
        tasks,
        instanceId: target.id,
        instanceName: target.name,
        reason: 'TASK_SUBMISSION_EMPTY: MaaFramework accepted 0 tasks for AccountScan',
      };
    }

    taskIds.forEach((maaTaskId, idx) => {
      const task = tasks[idx];
      if (task) {
        store.registerTaskIdName(maaTaskId, task.task_name ?? task.entry);
      }
    });

    return {
      ok: true,
      taskParam: primaryTaskParam,
      taskParams,
      tasks,
      taskIds,
      instanceId: target.id,
      instanceName: target.name,
    };
  } catch (err) {
    store.updateInstance(target.id, { isRunning: false });
    store.setInstanceTaskStatus(target.id, 'Failed');
    return {
      ok: false,
      taskParam: primaryTaskParam,
      taskParams,
      tasks,
      instanceId: target.id,
      instanceName: target.name,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function createAppStoreScheduleAdapter(): SchedulePolicyAdapter {
  return {
    listInstances: () =>
      useAppStore.getState().instances.map((inst) => ({
        instanceId: inst.id,
        instanceName: inst.name,
        policies: (inst.schedulePolicies ?? []).map((p) => ({
          ...p,
          weekdays: [...p.weekdays],
          times: [...p.times],
        })),
      })),
    upsertPolicy: (instanceId, policy) => {
      const store = useAppStore.getState();
      const target =
        store.instances.find((i) => i.id === instanceId) ??
        store.getActiveInstance() ??
        store.instances[0];
      const targetId = target?.id ?? instanceId;
      const existing = target?.schedulePolicies ?? [];
      const id =
        policy.id || `sched_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const next: SchedulePolicy = {
        id,
        name: policy.name,
        enabled: policy.enabled,
        weekdays: [...new Set(policy.weekdays)].sort((a, b) => a - b),
        times: [...new Set(policy.times)].sort((a, b) => a.localeCompare(b)),
        ...(policy.actionType ? { actionType: policy.actionType } : {}),
        ...(policy.notificationTitle ? { notificationTitle: policy.notificationTitle } : {}),
        ...(policy.notificationBody ? { notificationBody: policy.notificationBody } : {}),
        ...(policy.oneShotDate ? { oneShotDate: policy.oneShotDate } : {}),
      };
      const updated = existing.some((p) => p.id === id)
        ? existing.map((p) => (p.id === id ? next : p))
        : [...existing, next];
      if (target) store.updateInstance(targetId, { schedulePolicies: updated });
      return next;
    },
    togglePolicy: (instanceId, policyId, enabled) => {
      const store = useAppStore.getState();
      const target =
        store.instances.find((i) => i.id === instanceId) ??
        store.instances.find((i) => i.schedulePolicies?.some((p) => p.id === policyId));
      if (!target) return null;
      const existing = target.schedulePolicies ?? [];
      const found = existing.find((p) => p.id === policyId);
      if (!found) return null;
      const updatedPolicy = { ...found, enabled };
      store.updateInstance(target.id, {
        schedulePolicies: existing.map((p) => (p.id === policyId ? updatedPolicy : p)),
      });
      return updatedPolicy;
    },
    deletePolicy: (instanceId, policyId) => {
      const store = useAppStore.getState();
      const target =
        store.instances.find((i) => i.id === instanceId) ??
        store.instances.find((i) => i.schedulePolicies?.some((p) => p.id === policyId));
      if (!target) return false;
      const existing = target.schedulePolicies ?? [];
      const filtered = existing.filter((p) => p.id !== policyId);
      if (filtered.length === existing.length) return false;
      store.updateInstance(target.id, { schedulePolicies: filtered });
      return true;
    },
  };
}

export interface HostDeviceCapabilities extends DeviceCapabilityContext {
  canScanConnectedGame: boolean;
  hasAvailableBackgroundInstance: boolean;
}

export function buildHostCapabilities(
  scope: ProfileScope,
  deps?: {
    store?: Pick<
      AppState,
      | 'instances'
      | 'getActiveInstance'
      | 'instanceConnectionStatus'
      | 'selectedController'
      | 'projectInterface'
      | 'cachedAdbDevices'
      | 'cachedWin32Windows'
    >;
    isAndroid?: boolean;
    runtimeCaps?: AiRuntimeCapabilities | null;
    hasPreviousSnapshot?: boolean;
    previousSnapshotTime?: string;
  },
): HostDeviceCapabilities {
  const store = deps?.store ?? useAppStore.getState();
  const target =
    store.instances.find((i) => i.id === scope.profileId) ??
    store.getActiveInstance() ??
    store.instances[0];
  const android =
    deps?.isAndroid ?? (typeof window !== 'undefined' && '__FGAA_ANDROID__' in window);
  const connectedTarget =
    (target && isInstanceConnected(store, target) ? target : undefined) ??
    store.instances.find((i) => isInstanceConnected(store, i));
  const hasConnectedGame = Boolean(connectedTarget);
  const isBusyFarming = Boolean((connectedTarget ?? target)?.isRunning);
  const snap =
    deps?.hasPreviousSnapshot === undefined
      ? sharedRuntime?.snapshotStore.getOrCreate(scope)
      : undefined;
  const effectiveCaps = deps?.runtimeCaps !== undefined ? deps.runtimeCaps : cachedCapabilities;
  const androidBgReady = Boolean(android && effectiveCaps?.backgroundHeadlessPiReady);
  const hasConfiguredDesktopBg = store.instances.some((inst) =>
    hasConfiguredControllerInstance(inst, store),
  );
  const supportsBackgroundInstance = android ? androidBgReady : hasConfiguredDesktopBg;
  const activeDevice = connectedTarget ?? target;
  return {
    hasConnectedGame,
    canScanConnectedGame: hasConnectedGame,
    connectedDeviceLabel:
      activeDevice?.name ??
      activeDevice?.savedDevice?.adbDeviceName ??
      activeDevice?.controllerName ??
      undefined,
    deviceId: activeDevice?.controllerId ?? activeDevice?.id,
    supportsBackgroundInstance,
    hasAvailableBackgroundInstance: supportsBackgroundInstance,
    backgroundUnavailableReason: android
      ? androidBgReady
        ? undefined
        : tai(
            'ai.rt.host.androidBgUnavailable',
            'Android 端无界面后台 AI 暂未就绪，请检查系统 WebView / JavaScriptSandbox 支持状态',
          )
      : supportsBackgroundInstance
        ? undefined
        : tai(
            'ai.rt.host.noBgInstance',
            '未配置独立的后台可用实例，可使用当前已连接实例或手填导入',
          ),
    hasPreviousSnapshot:
      deps?.hasPreviousSnapshot ??
      Boolean(
        snap && (Object.keys(snap.servants).length > 0 || Object.keys(snap.inventory).length > 0),
      ),
    previousSnapshotTime: deps?.previousSnapshotTime ?? snap?.updatedAt,
    isBusyFarming,
    activeFarmingLabel: isBusyFarming
      ? tai('ai.rt.host.busyFarming', '{{name}} 刷本中', {
          name: activeDevice?.name ?? tai('ai.rt.host.currentInstance', '当前实例'),
        })
      : undefined,
  };
}

function resolveLiveDeviceCapabilities(scope: ProfileScope): DeviceCapabilityContext {
  return buildHostCapabilities(scope);
}

export interface AiPlannerDatasetPayload {
  region: string;
  dataVersion: string;
  checkedAt: string;
  dropDataAvailable: boolean;
  events: EventScheduleItem[];
  permanentQuests: EventScheduleItem['farmingQuests'];
  servantGrowthTables: Record<number, ServantGrowthTable>;
}

const PLANNER_CACHE_TTL_MS = 60_000;
const livePlannerCache = new Map<
  string,
  { fetchedAtMs: number; dataVersion: string; checkedAt: string; dataset: PlannerDataset }
>();

export function invalidateLiveAiPlannerDatasetCache(): void {
  livePlannerCache.clear();
  invalidateChaldeaLocalReadinessCache();
}

/**
 * Loads the local Chaldea AI planner dataset (events, permanent free quests, and servant growth
 * tables) via Tauri `chaldea_get_ai_planner_dataset`. Strictly local disk read (zero LLM/network);
 * safely returns null when offline/browser-only or when local Chaldea cache is not downloaded yet.
 */
export async function loadLiveAiPlannerDataset(
  region: AiRegion,
): Promise<{ dataset: PlannerDataset; checkedAt: string } | null> {
  if (!isTauri()) return null;
  const key = region.toUpperCase();
  const cached = livePlannerCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < PLANNER_CACHE_TTL_MS) {
    return { dataset: cached.dataset, checkedAt: cached.checkedAt };
  }
  try {
    const payload = await invoke<AiPlannerDatasetPayload>('chaldea_get_ai_planner_dataset', {
      request: { region: key, servantIds: null },
    });
    if (!payload || typeof payload !== 'object') return null;
    const dataset: PlannerDataset = {
      events: Array.isArray(payload.events) ? payload.events : [],
      permanentQuests: Array.isArray(payload.permanentQuests) ? payload.permanentQuests : [],
      servantGrowthTables:
        payload.servantGrowthTables && typeof payload.servantGrowthTables === 'object'
          ? payload.servantGrowthTables
          : {},
      dataVersion: payload.dataVersion || 'chaldea-local',
    };
    const checkedAt = payload.checkedAt || new Date().toISOString();
    livePlannerCache.set(key, {
      fetchedAtMs: Date.now(),
      dataVersion: dataset.dataVersion,
      checkedAt,
      dataset,
    });
    sharedRuntime?.dailyManager.registerRoutesFromPlannerDataset(dataset, region);
    return { dataset, checkedAt };
  } catch {
    return null;
  }
}

function mapChaldeaTeamToPublicRecord(
  team: DecodedTeamSummary,
  region: string,
): PublicTeamRecord {
  const slots = (team.slots ?? []).map((slot, idx) => {
    const pos = (typeof slot.position === 'number' ? slot.position : typeof slot.slot === 'number' ? slot.slot : idx) + 1;
    const skillsArr = Array.isArray(slot.skills)
      ? slot.skills
      : Array.isArray(slot.skillLvs)
        ? ([slot.skillLvs[0] ?? null, slot.skillLvs[1] ?? null, slot.skillLvs[2] ?? null] as [
            number | null,
            number | null,
            number | null,
          ])
        : ([null, null, null] as [number | null, number | null, number | null]);
    const npLevel = slot.npLevel ?? slot.npLv ?? undefined;
    return {
      position: pos,
      role: (slot.isSupport ? 'support' : 'own') as 'own' | 'support',
      ...(slot.svtId ? { servantId: slot.svtId } : {}),
      ...(slot.svtName ? { name: slot.svtName } : {}),
      ...(slot.ceId ? { ceId: slot.ceId } : {}),
      ...(typeof slot.ceMlb === 'boolean' ? { ceMlb: slot.ceMlb } : {}),
      requireSkills: skillsArr,
      ...(typeof npLevel === 'number' && npLevel > 0 ? { requireNpLevel: npLevel } : {}),
    };
  });

  const bonusCeCount = slots.filter((s) => typeof s.ceId === 'number' && s.ceId > 0).length;
  const title = team.questName
    ? `${team.questName} (${team.turnCount || 3}T)`
    : `Chaldea Team #${team.id}`;

  return {
    teamId: `chaldea_public:${team.id}`,
    author: team.author ?? team.username ?? 'chaldea',
    source: 'chaldea_public',
    region: region.toUpperCase(),
    questId: team.questId,
    phase: team.phase || 1,
    ...(team.enemyHash ? { enemyHash: team.enemyHash } : {}),
    title,
    notes: team.notes ?? '',
    likes: Number(team.up ?? 0),
    bonusCeCount,
    requiresConditionalCards: Boolean(team.hasCrit || team.hasFaceCards),
    draft: {
      draftId: `chaldea_draft_${team.id}`,
      name: title,
      slots,
      ...(team.mysticCodeId ? { mysticCodeId: team.mysticCodeId } : {}),
      wavesPlan: Array.from({ length: Math.max(1, Math.min(5, team.turnCount || 3)) }, (_, i) => ({
        wave: i + 1,
        attackerPosition: 1,
        baseNpDamageAtNp1: 0,
        npGainPercent: 100,
        skillClicks: 3,
        requiresOrderChange: Boolean(team.hasOrderChange && i === 2),
        conditionalBranch: Boolean(team.hasCrit || team.hasFaceCards),
      })),
      fgaExpressible: !team.hasCrit && !team.hasFaceCards,
      liveRecognizable: true,
    },
  };
}

function createLiveCommunityTeamsProvider(): CommunityTeamsProvider {
  return {
    searchLocalCollections: ({ region }) => {
      const collections = useBattleCollectionsStore.getState().collections;
      const entries = useBattleStore.getState().library.entries;
      const entryById = new Map(entries.map((e) => [e.id, e]));
      const results: PublicTeamRecord[] = [];

      // Prioritize GitHub repo subscriptions first, then local collections
      const ordered = [...collections].sort((a, b) => {
        if (a.kind === b.kind) return 0;
        return a.kind === 'github_repo_subscription' ? -1 : 1;
      });

      for (const col of ordered) {
        const source =
          col.kind === 'github_repo_subscription' ? 'github_collection' : 'local_template';
        const author =
          col.subscription?.repoRef.owner ?? col.name;
        for (const entryId of col.entryIds) {
          const entry = entryById.get(entryId);
          if (!entry) continue;
          const record = buildPublicTeamRecordFromBattleEntry(entry, {
            source,
            collectionId: col.id,
            collectionName: col.name,
            author,
            originUrl: col.originUrl ?? col.subscription?.repoRef.canonicalUrl ?? null,
            fallbackRegion: col.region ?? region,
          });
          if (record) results.push(record);
        }
      }
      return results;
    },
    searchChaldeaPublic: async ({ region, questId, phase, enemyHash }) => {
      if (!isTauri()) return [];
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return [];
      if (!questId || questId <= 0) return [];
      const normalizedRegion = (region || 'CN').toUpperCase() as AiRegion;
      const res = await chaldeaSearchTeams({
        mode: 'quest',
        region: aiRegionToChaldeaRegion(normalizedRegion),
        questId,
        phase,
        enemyHash: enemyHash ?? null,
        limit: 15,
      });
      return (res?.teams ?? []).map((t) => mapChaldeaTeamToPublicRecord(t, normalizedRegion));
    },
    searchDiscussions: async ({ region, questId, phase }) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return [];
      const settings = await ugcGetSettings();
      const enabledSources = settings.sources.filter((s) => s.enabled);
      if (enabledSources.length === 0) return [];
      const primary = enabledSources[0];
      const normalizedTargetRegion = region ? region.trim().toUpperCase() : '';
      const list = await ugcListDiscussions({
        sourceId: primary.id,
        kind: 'party',
        query: questId > 0 ? String(questId) : region,
        page: 1,
      });
      const out: PublicTeamRecord[] = [];
      const candidateItems = list.items.filter((item) => {
        if (item.itemType !== 'party') return false;
        if (!normalizedTargetRegion || !item.region) return true;
        const itemRegion = item.region.trim().toUpperCase();
        return itemRegion === 'ALL' || itemRegion === normalizedTargetRegion;
      });
      for (const item of candidateItems.slice(0, 5)) {
        try {
          const loaded = await ugcLoadDiscussion({
            sourceId: primary.id,
            kind: 'party',
            discussionId: item.id,
            discussionNumber: item.number,
          });
          if (!loaded.payload || typeof loaded.payload !== 'object') continue;
          const meta = (loaded.meta ?? {}) as Partial<OnlinePartyMeta>;
          const explicitRegion = (meta.region ?? item.region ?? '').trim().toUpperCase();
          if (
            normalizedTargetRegion &&
            explicitRegion &&
            explicitRegion !== 'ALL' &&
            explicitRegion !== normalizedTargetRegion
          ) {
            continue;
          }
          const mapped = buildPublicTeamRecordFromBattleEntry(
            { id: `disc_${loaded.number}`, data: loaded.payload as Record<string, never> },
            {
              source: 'local_template',
              author: loaded.authorLogin || item.authorLogin,
              originUrl: loaded.url,
              fallbackRegion: explicitRegion || normalizedTargetRegion || null,
            },
          );
          if (mapped) {
            if (
              normalizedTargetRegion &&
              mapped.region &&
              mapped.region.toUpperCase() !== 'ALL' &&
              mapped.region.toUpperCase() !== normalizedTargetRegion
            ) {
              continue;
            }
            out.push({
              ...mapped,
              teamId: `github_discussions:${primary.id}:${loaded.number}`,
              source: 'github_discussions',
              title: meta.displayName || loaded.title,
              notes: loaded.introduction || mapped.notes,
              questId: meta.questId ?? mapped.questId,
              phase: phase ?? mapped.phase,
            });
          }
        } catch {
          // Ignore malformed/unparseable community posts.
        }
      }
      return out;
    },
  };
}

let sharedRuntime: FgaaAiRuntimeBundle | null = null;
let runtimeStoreUnsubscribe: (() => void) | null = null;
let navCatalogUnsubscribe: (() => void) | null = null;

function syncAccountScanLongTaskFromRun(run: RuntimeRun, staged: AccountScanDraft): void {
  const activeScanTasks = sharedLongTaskCenter
    .listAll()
    .filter(
      (task) =>
        task.jobType === 'account_scan' &&
        task.status !== 'completed' &&
        task.status !== 'cancelled' &&
        task.status !== 'failed',
    );
  for (const task of activeScanTasks) {
    const expectedIds = Array.isArray(task.inputSnapshot?.scanTaskIds)
      ? (task.inputSnapshot.scanTaskIds as string[])
      : [];
    if (expectedIds.length > 0 && run.taskId && !expectedIds.includes(run.taskId)) {
      continue;
    }
    const nextCompleted = Math.min(task.total ?? 1, (task.completed ?? 0) + 1);
    const total = task.total ?? Math.max(1, expectedIds.length || 1);
    const isFinished = nextCompleted >= total;
    sharedLongTaskCenter.emitProgress({
      taskId: task.taskId,
      stepId: `scan_${staged.scope}`,
      attempt: 1,
      seq: (task.lastEventSeq ?? 0) + 1,
      timestamp: staged.capturedAt,
      skillId: 'account_scan',
      stageLabel: staged.scope,
      status: isFinished ? 'completed' : 'running',
      completed: nextCompleted,
      total,
      unit: task.unit,
      summary: tai(
        'ai.accountScan.longTaskCompletedSummary',
        '已完成 {{scope}} 扫描（{{verified}} 项已验证 · {{pending}} 项待确认）',
        {
          scope: staged.scope,
          verified: staged.verifiedRows.length,
          pending: staged.pendingReviewRows.length,
        },
      ),
    });
  }
}

function ensureRuntimeEventSubscriptions(rt: FgaaAiRuntimeBundle): void {
  if (runtimeStoreUnsubscribe) return;
  runtimeStoreUnsubscribe = useFgaaRuntimeStore.subscribe((state) => {
    const appState = useAppStore.getState();
    for (const [instanceId, runs] of Object.entries(state.instances)) {
      if (!Array.isArray(runs) || runs.length === 0) continue;
      const { scope } = resolveActiveProfileScope({
        instances: appState.instances,
        activeInstanceId: instanceId,
      });
      for (const run of runs) {
        if (run.mode === 'AccountScan') {
          const staged = sharedAccountScanReviewStore.ingestRuntimeRun(run, scope);
          if (staged) {
            syncAccountScanLongTaskFromRun(run, staged);
          }
        }
        if (run.details?.battle) {
          rt.dailyManager.ingestRuntimeRunSettlement(run, scope);
        }
      }
    }
  });
}

function createLiveWikiIndexProvider(): WikiIndexProvider {
  return {
    ensureWikiIndex: async (sections: readonly WikiIndexSection[], signal?: AbortSignal) => {
      if (signal?.aborted) {
        return {
          index: null,
          status: 'service_unavailable',
          errorMessage: tai('ai.rt.tool.cancelled', '工具调用已取消'),
        };
      }
      const uniqueSections: WikiIndexSection[] = ['core'];
      for (const sec of sections) {
        if (!uniqueSections.includes(sec)) uniqueSections.push(sec);
      }
      const store = useChaldeaDataStore.getState();
      try {
        if (!store.wikiIndex || !store.loadedSections.core) {
          await store.ensureSection('core');
        }
        if (signal?.aborted) {
          return {
            index: null,
            status: 'service_unavailable',
            errorMessage: tai('ai.rt.tool.cancelled', '工具调用已取消'),
          };
        }
        for (const sec of uniqueSections) {
          if (sec === 'core') continue;
          const cur = useChaldeaDataStore.getState();
          if (!cur.loadedSections[sec]) {
            await cur.ensureSection(sec);
          }
        }
      } catch {
        // Handled cleanly below based on store state & local readiness probe.
      }
      const latest = useChaldeaDataStore.getState();
      if (latest.wikiIndex && (latest.loadedSections.core || latest.wikiIndex.servants.length > 0)) {
        return { index: latest.wikiIndex, status: 'ok' };
      }
      const readiness = await probeChaldeaLocalReadiness().catch(() => ({
        downloaded: false,
        stale: false,
      }));
      return {
        index: null,
        status: readiness.downloaded ? 'service_unavailable' : 'not_downloaded',
        errorMessage: latest.sectionErrors.core ?? undefined,
      };
    },
  };
}

export function getSharedAiRuntime(): FgaaAiRuntimeBundle {
  if (!sharedRuntime) {
    setDefaultCommunityTeamsProvider(createLiveCommunityTeamsProvider());
    const liveChaldea = createLiveChaldeaDataProvider();
    liveChaldea.getDataFreshness = () => probeChaldeaLocalReadiness();

    sharedRuntime = createFgaaAiRuntime({
      artifacts: sharedArtifactStore,
      taskCenter: sharedLongTaskCenter,
      planStore: sharedPlanStore,
      sandboxManager: sharedSandboxManager,
      incidentRecorder: sharedIncidentRecorder,
      interactionManager: sharedInteractionManager,
      persistence: sharedAiPersistence,
      chaldeaProvider: liveChaldea,
      wikiIndexProvider: createLiveWikiIndexProvider(),
      plannerDatasetProvider: async (region) => {
        const loaded = await loadLiveAiPlannerDataset(region);
        return loaded?.dataset ?? null;
      },
      allowTestDatasetFallback: false,
      getDeviceCapabilities: resolveLiveDeviceCapabilities,
      scheduleAdapter: createAppStoreScheduleAdapter(),
      isWebOnline: () => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true),
      includeBingInAuto: () => true,
      isBrowserForegroundAvailable: () =>
        typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true,
    });
    sharedRuntime.memoryStore.attachPersistence(sharedAiPersistence);
    sharedRuntime.snapshotStore.attachPersistence(sharedAiPersistence);
    sharedRuntime.dailyManager.attachNavigationCatalogProvider(
      () => useNavigationCatalogStore.getState().snapshot,
    );
    const existingCatalog = useNavigationCatalogStore.getState().snapshot;
    if (existingCatalog) {
      sharedRuntime.dailyManager.syncFromNavigationCatalog(existingCatalog);
    }
    if (!navCatalogUnsubscribe) {
      navCatalogUnsubscribe = subscribeNavigationCatalog((snapshot) => {
        sharedRuntime?.dailyManager.syncFromNavigationCatalog(snapshot);
      });
    }
    ensureRuntimeEventSubscriptions(sharedRuntime);
    void syncExternalSkillsToCatalog(sharedRuntime.orchestrator.catalog);
  }
  return sharedRuntime;
}

/**
 * Hot-reloads installed external AI skills into the live ControlledSkillCatalog.
 */
export async function refreshSharedExternalSkills(): Promise<void> {
  const rt = getSharedAiRuntime();
  await syncExternalSkillsToCatalog(rt.orchestrator.catalog);
}

/**
 * Trigger the unified host recovery pipeline on startup, network reconnect, or foreground return.
 */
export async function triggerHostAiRecovery(
  scope: ProfileScope,
  trigger: RecoveryTrigger,
): Promise<void> {
  const rt = getSharedAiRuntime();
  await Promise.all([
    sharedChatSessionStore.hydrateFromPersistence(scope),
    rt.memoryStore.hydrateFromPersistence(scope),
    rt.snapshotStore.hydrateFromPersistence(scope),
    rt.planStore.hydrateFromPersistence(scope),
    rt.interactionManager.hydrateFromPersistence(scope),
    syncExternalSkillsToCatalog(rt.orchestrator.catalog),
    useBattleCollectionsStore.getState().load().catch(() => {}),
    rt.scheduler.recoverAll({
      scope,
      trigger,
      online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
    }),
  ]);
}

export async function loadAiHostConfig(): Promise<AiHostConfig> {
  if (!isTauri()) return publishAiConfig(fallbackConfig);
  const loaded = await invoke<AiHostConfig>('fgaa_ai_load_config');
  return publishAiConfig(loaded);
}

export async function saveAiHostConfig(config: AiHostConfig): Promise<AiHostConfig> {
  if (!isTauri()) {
    fallbackConfig = structuredClone(config);
    notifySyncDirty('global_settings');
    return publishAiConfig(fallbackConfig);
  }
  const saved = await invoke<AiHostConfig>('fgaa_ai_save_config', { config });
  notifySyncDirty('global_settings');
  return publishAiConfig(saved);
}

export async function setAiProviderSecret(
  providerId: string,
  apiKey: string,
): Promise<AiHostConfig> {
  if (!isTauri()) {
    fallbackConfig = {
      ...fallbackConfig,
      providers: fallbackConfig.providers.map((p) =>
        p.id === providerId
          ? {
              ...p,
              hasApiKey: apiKey.trim().length > 0,
              apiKeyHint:
                apiKey.trim().length >= 4
                  ? `****${apiKey.trim().slice(-4)}`
                  : apiKey.trim()
                    ? '****'
                    : null,
            }
          : p,
      ),
    };
    return publishAiConfig(fallbackConfig);
  }
  const updated = await invoke<AiHostConfig>('fgaa_ai_set_provider_secret', {
    providerId,
    apiKey,
  });
  return publishAiConfig(updated);
}

export async function deleteAiProviderSecret(providerId: string): Promise<AiHostConfig> {
  if (!isTauri()) {
    return setAiProviderSecret(providerId, '');
  }
  const updated = await invoke<AiHostConfig>('fgaa_ai_delete_provider_secret', { providerId });
  return publishAiConfig(updated);
}

/**
 * Applies detected `supportsTools` and `supportsVision` probe capabilities from a successful
 * connection test onto the matching provider entry (preserving existing values for `null`/`undefined`).
 */
export function applyConnectionTestResultToConfig(
  config: AiHostConfig,
  providerId: string,
  result: AiConnectionTestResult,
): { nextConfig: AiHostConfig; changed: boolean } {
  if (!result.ok) {
    return { nextConfig: config, changed: false };
  }
  let changed = false;
  const nextProviders = config.providers.map((p) => {
    if (p.id !== providerId) return p;
    const nextTools =
      result.supportsTools !== null && result.supportsTools !== undefined
        ? result.supportsTools
        : p.supportsTools;
    const nextVision =
      result.supportsVision !== null && result.supportsVision !== undefined
        ? result.supportsVision
        : p.supportsVision;
    if (nextTools !== p.supportsTools || nextVision !== p.supportsVision) {
      changed = true;
      return {
        ...p,
        supportsTools: nextTools,
        supportsVision: nextVision,
      };
    }
    return p;
  });
  return {
    nextConfig: changed ? { ...config, providers: nextProviders } : config,
    changed,
  };
}

export async function testAiConnection(params: {
  providerId?: string;
  baseUrl: string;
  model: string;
  ephemeralApiKey?: string;
}): Promise<AiConnectionTestResult> {
  if (!isTauri()) {
    return {
      ok: false,
      statusCode: 0,
      durationMs: 0,
      supportsTools: null,
      supportsVision: null,
      modelEcho: null,
      errorCode: 'HOST_REQUIRED',
      message: tai(
        'ai.rt.host.hostRequiredTest',
        '请通过桌面或 Android 宿主代理测试连接（密钥不会留在浏览器中）',
      ),
    };
  }
  return await invoke<AiConnectionTestResult>('fgaa_ai_test_connection', {
    providerId: params.providerId ?? null,
    baseUrl: params.baseUrl,
    model: params.model,
    ephemeralApiKey: params.ephemeralApiKey ?? null,
  });
}

export async function listAiProviderModels(params: {
  providerId?: string;
  baseUrl: string;
  ephemeralApiKey?: string;
}): Promise<AiListModelsResult> {
  if (!isTauri()) {
    return {
      ok: false,
      statusCode: 0,
      durationMs: 0,
      models: [],
      errorCode: 'HOST_REQUIRED',
      message: tai(
        'ai.rt.host.hostRequiredListModels',
        '请通过桌面或 Android 宿主代理拉取模型列表（密钥不会留在浏览器中）',
      ),
    };
  }
  return await invoke<AiListModelsResult>('fgaa_ai_list_models', {
    providerId: params.providerId ?? null,
    baseUrl: params.baseUrl,
    ephemeralApiKey: params.ephemeralApiKey ?? null,
  });
}

export async function getAiRuntimeCapabilities(): Promise<AiRuntimeCapabilities> {
  if (!isTauri()) {
    const browserCaps: AiRuntimeCapabilities = {
      platform: 'browser',
      piCoreVersion: '1.10.0',
      credentialBackend: 'none',
      foregroundPiReady: true,
      backgroundHeadlessPiReady: false,
      backgroundStatusReason: 'browser_preview_no_host_proxy',
      hostProxyTransport: false,
    };
    cachedCapabilities = browserCaps;
    return browserCaps;
  }
  const caps = await invoke<AiRuntimeCapabilities>('fgaa_ai_runtime_capabilities');
  cachedCapabilities = caps;
  return caps;
}

export interface AndroidHeadlessPiRecoveryTriggerRequest {
  incidentId?: string;
  incidentSummary?: string;
  providerId: string;
  model?: string;
  grantedTools?: string[];
  maxSteps?: number;
  maxClicks?: number;
  simulationMode?: boolean;
  delayMs?: number;
}

export async function getAndroidHeadlessPiRecoveryStatus(): Promise<Record<string, unknown> | null> {
  if (!isTauri()) return null;
  return await invoke<Record<string, unknown>>('fgaa_android_pi_recovery_status');
}

export async function triggerAndroidHeadlessPiRecovery(
  request: AndroidHeadlessPiRecoveryTriggerRequest,
): Promise<Record<string, unknown>> {
  if (!isTauri()) {
    return { accepted: false, error: 'Android headless Pi runtime requires Android host' };
  }
  return await invoke<Record<string, unknown>>('fgaa_android_pi_trigger_recovery', { request });
}

export async function cancelAndroidHeadlessPiRecovery(
  reason?: string,
): Promise<Record<string, unknown>> {
  if (!isTauri()) {
    return { cancelled: false };
  }
  return await invoke<Record<string, unknown>>('fgaa_android_pi_cancel_recovery', {
    reason: reason ?? 'user_requested',
  });
}

export async function getAiUsageStats(): Promise<AiUsageAccumulator> {
  if (!isTauri()) {
    return {
      total: {
        requests: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        unknownUsageRequests: 0,
        totalDurationMs: 0,
      },
      byProvider: {},
    };
  }
  return await invoke<AiUsageAccumulator>('fgaa_ai_usage_stats');
}
