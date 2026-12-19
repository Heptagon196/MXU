import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import { ArtifactStore } from './artifactStore';
import { IncidentRecorder } from './incidentRecorder';
import { LongTaskCenter } from './longTaskCenter';
import { LongTermPlanStore } from './longTermPlanner';
import { SandboxWorkspaceManager } from './sandboxWorkspace';
import {
  DEFAULT_AI_HOST_CONFIG,
  type AiConnectionTestResult,
  type AiHostConfig,
  type AiRuntimeCapabilities,
  type AiUsageAccumulator,
} from './types';

let fallbackConfig: AiHostConfig = structuredClone(DEFAULT_AI_HOST_CONFIG);

export const sharedArtifactStore = new ArtifactStore();
export const sharedLongTaskCenter = new LongTaskCenter();
export const sharedSandboxManager = new SandboxWorkspaceManager();
export const sharedPlanStore = new LongTermPlanStore();
export const sharedIncidentRecorder = new IncidentRecorder();

export async function loadAiHostConfig(): Promise<AiHostConfig> {
  if (!isTauri()) return structuredClone(fallbackConfig);
  return await invoke<AiHostConfig>('fgaa_ai_load_config');
}

export async function saveAiHostConfig(config: AiHostConfig): Promise<AiHostConfig> {
  if (!isTauri()) {
    fallbackConfig = structuredClone(config);
    return structuredClone(fallbackConfig);
  }
  return await invoke<AiHostConfig>('fgaa_ai_save_config', { config });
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
                apiKey.trim().length >= 4 ? `****${apiKey.trim().slice(-4)}` : apiKey.trim() ? '****' : null,
            }
          : p,
      ),
    };
    return structuredClone(fallbackConfig);
  }
  return await invoke<AiHostConfig>('fgaa_ai_set_provider_secret', {
    providerId,
    apiKey,
  });
}

export async function deleteAiProviderSecret(providerId: string): Promise<AiHostConfig> {
  if (!isTauri()) {
    return setAiProviderSecret(providerId, '');
  }
  return await invoke<AiHostConfig>('fgaa_ai_delete_provider_secret', { providerId });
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
