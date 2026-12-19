import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import { useAppStore } from '@/stores/appStore';
import type { SchedulePolicy } from '@/types/interface';
import { ArtifactStore } from './artifactStore';
import { createFgaaAiRuntime, type FgaaAiRuntimeBundle } from './createFgaaAiRuntime';
import { IncidentRecorder } from './incidentRecorder';
import { LongTaskCenter } from './longTaskCenter';
import { LongTermPlanStore } from './longTermPlanner';
import type { SchedulePolicyAdapter } from './plannerTools';
import { SandboxWorkspaceManager } from './sandboxWorkspace';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiConnectionTestResult,
  type AiHostConfig,
  type AiRuntimeCapabilities,
  type AiUsageAccumulator,
} from './types';

let fallbackConfig: AiHostConfig = structuredClone(DEFAULT_AI_HOST_CONFIG);
let latestConfig: AiHostConfig = structuredClone(DEFAULT_AI_HOST_CONFIG);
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

export const sharedArtifactStore = new ArtifactStore();
export const sharedLongTaskCenter = new LongTaskCenter();
export const sharedSandboxManager = new SandboxWorkspaceManager();
export const sharedPlanStore = new LongTermPlanStore();
export const sharedIncidentRecorder = new IncidentRecorder();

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

let sharedRuntime: FgaaAiRuntimeBundle | null = null;
export function getSharedAiRuntime(): FgaaAiRuntimeBundle {
  if (!sharedRuntime) {
    sharedRuntime = createFgaaAiRuntime({
      artifacts: sharedArtifactStore,
      taskCenter: sharedLongTaskCenter,
      planStore: sharedPlanStore,
      incidentRecorder: sharedIncidentRecorder,
      scheduleAdapter: createAppStoreScheduleAdapter(),
    });
  }
  return sharedRuntime;
}

export async function loadAiHostConfig(): Promise<AiHostConfig> {
  if (!isTauri()) return publishAiConfig(fallbackConfig);
  const loaded = await invoke<AiHostConfig>('fgaa_ai_load_config');
  return publishAiConfig(loaded);
}

export async function saveAiHostConfig(config: AiHostConfig): Promise<AiHostConfig> {
  if (!isTauri()) {
    fallbackConfig = structuredClone(config);
    return publishAiConfig(fallbackConfig);
  }
  const saved = await invoke<AiHostConfig>('fgaa_ai_save_config', { config });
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
      message: '请通过桌面或 Android 宿主代理测试连接（密钥不会留在浏览器中）',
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
    return {
      platform: 'browser',
      piCoreVersion: '1.10.0',
      credentialBackend: 'none',
      foregroundPiReady: true,
      backgroundHeadlessPiReady: false,
      backgroundStatusReason: 'browser_preview_no_host_proxy',
      hostProxyTransport: false,
    };
  }
  return await invoke<AiRuntimeCapabilities>('fgaa_ai_runtime_capabilities');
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
