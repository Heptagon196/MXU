import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import { useAppStore } from '@/stores/appStore';
import type { SchedulePolicy } from '@/types/interface';
import { useShellNavigationStore } from '../shellNavigationStore';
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
  buildPublicTeamRecordFromBattleEntry,
  setDefaultCommunityTeamsProvider,
  type CommunityTeamsProvider,
  type PublicTeamRecord,
} from './battleGenerationAndTuning';
import { createDefaultAiPersistenceAdapter, type AiPersistenceAdapter } from './aiPersistence';
import { tai } from './aiLocaleText';
import { ArtifactStore } from './artifactStore';
import { ChatSessionStore } from './chatSessionStore';
import { createLiveChaldeaDataProvider } from './chaldeaDataAdapter';
import { createFgaaAiRuntime, type FgaaAiRuntimeBundle } from './createFgaaAiRuntime';
import { IncidentRecorder } from './incidentRecorder';
import { HostInteractionManager, type DeviceCapabilityContext } from './interactionTools';
import { LongTaskCenter } from './longTaskCenter';
import { LongTermPlanStore } from './longTermPlanner';
import type { SchedulePolicyAdapter } from './plannerTools';
import { SandboxWorkspaceManager } from './sandboxWorkspace';
import type { RecoveryTrigger } from './taskScheduler';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiConnectionTestResult,
  type AiHostConfig,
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

export const sharedAiPersistence: AiPersistenceAdapter = createDefaultAiPersistenceAdapter();
export const sharedArtifactStore = new ArtifactStore();
export const sharedLongTaskCenter = new LongTaskCenter({ persistence: sharedAiPersistence });
export const sharedSandboxManager = new SandboxWorkspaceManager();
export const sharedPlanStore = new LongTermPlanStore({ persistence: sharedAiPersistence });
export const sharedIncidentRecorder = new IncidentRecorder();
export const sharedInteractionManager = new HostInteractionManager({
  persistence: sharedAiPersistence,
});
export const sharedChatSessionStore = new ChatSessionStore({
  persistence: sharedAiPersistence,
});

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

function resolveLiveDeviceCapabilities(scope: ProfileScope): DeviceCapabilityContext {
  const store = useAppStore.getState();
  const target =
    store.instances.find((i) => i.id === scope.profileId) ??
    store.getActiveInstance() ??
    store.instances[0];
  const android = typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
  const hasConnectedGame = Boolean(target?.controllerId);
  const isBusyFarming = Boolean(target?.isRunning);
  const snap = sharedRuntime?.snapshotStore.getOrCreate(scope);
  const androidBgReady = Boolean(android && cachedCapabilities?.backgroundHeadlessPiReady);
  return {
    hasConnectedGame,
    connectedDeviceLabel: target?.name ?? target?.controllerName ?? undefined,
    deviceId: target?.controllerId ?? target?.id,
    supportsBackgroundInstance: android ? androidBgReady : store.instances.length > 1,
    backgroundUnavailableReason: android
      ? androidBgReady
        ? undefined
        : tai(
            'ai.rt.host.androidBgUnavailable',
            'Android 端无界面后台 AI 暂未就绪，请检查系统 WebView / JavaScriptSandbox 支持状态',
          )
      : tai(
          'ai.rt.host.noBgInstance',
          '未配置独立的后台可用实例，可使用当前已连接实例或手填导入',
        ),
    hasPreviousSnapshot: Boolean(
      snap && (Object.keys(snap.servants).length > 0 || Object.keys(snap.inventory).length > 0),
    ),
    previousSnapshotTime: snap?.updatedAt,
    isBusyFarming,
    activeFarmingLabel: isBusyFarming
      ? tai('ai.rt.host.busyFarming', '{{name}} 刷本中', {
          name: target?.name ?? tai('ai.rt.host.currentInstance', '当前实例'),
        })
      : undefined,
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
export function getSharedAiRuntime(): FgaaAiRuntimeBundle {
  if (!sharedRuntime) {
    setDefaultCommunityTeamsProvider(createLiveCommunityTeamsProvider());
    const liveChaldea = createLiveChaldeaDataProvider();
    liveChaldea.getDataFreshness = () => {
      const data = useShellNavigationStore.getState().chaldeaData;
      return {
        downloaded: data.readyOnce || data.phase === 'ready',
        stale: data.phase === 'offline' || data.phase === 'error',
      };
    };

    sharedRuntime = createFgaaAiRuntime({
      artifacts: sharedArtifactStore,
      taskCenter: sharedLongTaskCenter,
      planStore: sharedPlanStore,
      incidentRecorder: sharedIncidentRecorder,
      interactionManager: sharedInteractionManager,
      persistence: sharedAiPersistence,
      chaldeaProvider: liveChaldea,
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
