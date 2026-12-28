import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/utils/paths';
import type {
  AgentConsoleSettings,
  AgentConsoleStatusDto,
  AgentDraftRecord,
  AgentSimReplyPayload,
  ApprovePairChallengeParams,
  AuditSummaryDto,
  BattleTraceSummary,
  BindScope,
  CampaignLedger,
  CreatedMcpClientDto,
  CreatedSessionDto,
  CreateMcpClientParams,
  CreateSessionParams,
  DiscoveredLanPeer,
  LocalInterfaceInfo,
  LocalRevocationReport,
  McpClientSummaryDto,
  OutboundRemotePeerRecord,
  PairRemotePeerParams,
  PairRequestOutcome,
  PollRemotePairParams,
  PollRemotePairResultDto,
  PromoteDraftResultDto,
  RecoveryActionKind,
  RemotePeerHttpResponse,
  RemoteProxyActionParams,
  RemoteProxySaveDraftParams,
  RemoteProxyStagePatchParams,
  RemoteProxyValidatePatchParams,
  RuntimeSnapshotDto,
  ScreenshotGateSettings,
  SessionSummary,
  SessionTtl,
  SqRefillPolicy,
  TrustedPeerSummaryDto,
  UpdateAuthorizationParams,
} from './types';

export const DEFAULT_AGENT_CONSOLE_SCREENSHOT_ENABLED = true;
export const DEFAULT_AGENT_CONSOLE_FALLBACK_INPUT_ENABLED = true;
export const DEFAULT_AGENT_CONSOLE_SCOPE: BindScope = 'lan';
export const DEFAULT_AGENT_CONSOLE_DISPLAY_URLS = [
  'http://192.168.1.20:12702',
  'http://127.0.0.1:12702',
] as const;

export const SESSION_TTL_OPTIONS: readonly SessionTtl[] = [
  'until_app_exit',
  'hours24',
  'days7',
  'persistent',
] as const;

export function ttlToMcpHours(ttl: SessionTtl): number | null {
  switch (ttl) {
    case 'hours24':
      return 24;
    case 'days7':
      return 168;
    case 'until_app_exit':
    case 'persistent':
    default:
      return null;
  }
}

export function inferAuthorizationTtl(
  ttl: SessionTtl | null | undefined,
  createdAt?: string | null,
  expiresAt?: string | null,
): SessionTtl {
  if (
    ttl === 'until_app_exit' ||
    ttl === 'hours24' ||
    ttl === 'days7' ||
    ttl === 'persistent'
  ) {
    return ttl;
  }
  if (!expiresAt) {
    return 'persistent';
  }
  const expMs = new Date(expiresAt).getTime();
  if (Number.isNaN(expMs)) {
    return 'until_app_exit';
  }
  const createdMs = createdAt ? new Date(createdAt).getTime() : Number.NaN;
  const durationHours = !Number.isNaN(createdMs)
    ? (expMs - createdMs) / 3_600_000
    : (expMs - Date.now()) / 3_600_000;
  return durationHours <= 36 ? 'hours24' : 'days7';
}

export function formatAddedDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

type StatusUrlCandidate = Pick<
  AgentConsoleStatusDto,
  'scope' | 'urls' | 'actualPort' | 'configuredPort' | 'localInterfaces'
> & {
  displayUrls?: string[];
};

const stripTrailingSlash = (url: string) => url.trim().replace(/\/+$/, '');

export function isLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.startsWith('127.')
    );
  } catch {
    return /^https?:\/\/(127\.|localhost\b|\[::1\]|::1)/i.test(trimmed);
  }
}

export function pickPreferredLanUrl(status: StatusUrlCandidate | null | undefined): string | null {
  if (!status || status.scope !== 'lan') return null;
  const candidates = [
    ...(Array.isArray(status.urls) ? status.urls : []),
    ...(Array.isArray(status.displayUrls) ? status.displayUrls : []),
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const normalized = stripTrailingSlash(raw);
    if (normalized && !isLoopbackUrl(normalized)) {
      return normalized;
    }
  }
  const port = status.actualPort > 0 ? status.actualPort : status.configuredPort;
  if (port > 0 && Array.isArray(status.localInterfaces)) {
    const privateIface = status.localInterfaces.find(
      (iface) => iface.ip && !iface.isLoopback && iface.isPrivate,
    );
    if (privateIface) {
      return `http://${privateIface.ip.trim()}:${port}`;
    }
  }
  return null;
}

export function formatDisplayAddress(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const cleaned = stripTrailingSlash(rawUrl).replace(/^https?:\/\//i, '');
  return cleaned || null;
}

export function preferLanBaseUrl(rawUrl: string, preferredLanBaseUrl: string | null): string {
  if (!preferredLanBaseUrl || !isLoopbackUrl(rawUrl)) return rawUrl;
  try {
    const target = new URL(rawUrl);
    const lanBase = new URL(preferredLanBaseUrl);
    target.protocol = lanBase.protocol;
    target.hostname = lanBase.hostname;
    target.port = lanBase.port;
    return target.toString();
  } catch {
    const lanOrigin = stripTrailingSlash(preferredLanBaseUrl);
    return rawUrl.replace(/^https?:\/\/[^/]+/i, lanOrigin);
  }
}

export interface ResolvedSessionConnectionUrls {
  connectUrl: string;
  shortBaseUrl: string;
  shortStatusUrl: string;
  shortManualUrl: string;
}

export function resolveSessionConnectionUrls(
  created: Pick<
    CreatedSessionDto,
    'token' | 'sessionUrl' | 'manualUrl' | 'bearerApiBaseUrl' | 'connectUrl' | 'shortBaseUrl'
  >,
  preferredLanBaseUrl: string | null = null,
): ResolvedSessionConnectionUrls {
  const extractOrigin = (rawUrl: string | undefined): string | null => {
    if (!rawUrl || !rawUrl.trim()) return null;
    const preferred = preferLanBaseUrl(rawUrl.trim(), preferredLanBaseUrl);
    try {
      return new URL(preferred).origin;
    } catch {
      return null;
    }
  };

  const origin =
    extractOrigin(created.connectUrl) ??
    extractOrigin(created.shortBaseUrl) ??
    extractOrigin(created.bearerApiBaseUrl) ??
    extractOrigin(created.sessionUrl);

  const explicitConnect = created.connectUrl?.trim();
  const connectUrl = explicitConnect
    ? preferLanBaseUrl(explicitConnect, preferredLanBaseUrl)
    : origin && created.token?.trim()
      ? `${origin}/agent/connect?token=${encodeURIComponent(created.token.trim())}`
      : preferLanBaseUrl(created.sessionUrl, preferredLanBaseUrl);

  const explicitShortBase = created.shortBaseUrl?.trim();
  const shortBaseUrl = stripTrailingSlash(
    explicitShortBase
      ? preferLanBaseUrl(explicitShortBase, preferredLanBaseUrl)
      : origin
        ? `${origin}/agent`
        : preferLanBaseUrl(created.bearerApiBaseUrl, preferredLanBaseUrl).replace(/\/api\/v1\/?$/, ''),
  );

  return {
    connectUrl,
    shortBaseUrl,
    shortStatusUrl: `${shortBaseUrl}/api/v1/status`,
    shortManualUrl: `${shortBaseUrl}/manual`,
  };
}

function normalizeCreatedSession(created: CreatedSessionDto): CreatedSessionDto {
  const resolved = resolveSessionConnectionUrls(created, null);
  return {
    ...created,
    connectUrl: created.connectUrl?.trim() ? created.connectUrl : resolved.connectUrl,
    shortBaseUrl: created.shortBaseUrl?.trim() ? created.shortBaseUrl : resolved.shortBaseUrl,
  };
}

export interface PendingPairChallenge {
  challengeId: string;
  deviceName: string;
  platform?: string;
  verifyCode: string;
  requestedRole: 'observer' | 'tuner' | 'operator';
  peerIp?: string;
  peerPort?: number;
}

export interface AgentConsoleBridgeAdapter {
  // Lifecycle & Settings
  getStatus(instanceId?: string): Promise<AgentConsoleStatusDto>;
  getSettings(): Promise<AgentConsoleSettings>;
  updateSettings(
    settings: AgentConsoleSettings,
    screenshotSettings?: ScreenshotGateSettings,
  ): Promise<AgentConsoleStatusDto>;
  updateScreenshotSettings(
    screenshotSettings: ScreenshotGateSettings,
  ): Promise<ScreenshotGateSettings>;
  start(): Promise<AgentConsoleStatusDto>;
  stop(): Promise<AgentConsoleStatusDto>;
  restart(): Promise<AgentConsoleStatusDto>;
  localInterfaces(): Promise<LocalInterfaceInfo[]>;

  // Sessions & Independent MCP Clients
  listSessions(): Promise<SessionSummary[]>;
  createSession(params: CreateSessionParams): Promise<CreatedSessionDto>;
  rotateSession(sessionId: string): Promise<CreatedSessionDto>;
  revokeSession(sessionId: string): Promise<boolean>;
  revokeAllSessions(): Promise<number>;
  listMcpClients(): Promise<McpClientSummaryDto[]>;
  createMcpClient(params: CreateMcpClientParams): Promise<CreatedMcpClientDto>;
  revokeMcpClient(clientId: string): Promise<boolean>;
  updateAuthorization?(params: UpdateAuthorizationParams): Promise<void>;

  // Local Priority & Snapshot
  localTakeover(instanceId?: string): Promise<LocalRevocationReport>;
  localEmergencyStop(instanceId?: string): Promise<LocalRevocationReport>;
  getRuntimeSnapshot(instanceId?: string): Promise<RuntimeSnapshotDto>;

  // Draft Inbox & Audit
  listDrafts(): Promise<AgentDraftRecord[]>;
  getDraft(draftId: string): Promise<AgentDraftRecord | null>;
  rejectDraft(draftId: string): Promise<boolean>;
  promoteDraft(params: {
    draftId: string;
    entryId?: string;
    entryName?: string;
  }): Promise<PromoteDraftResultDto>;
  getAuditSummary(limit?: number): Promise<AuditSummaryDto>;

  // LAN Discovery, Pairing & PC Pi Remote Target Proxy
  scanLanPeers(timeoutMs?: number): Promise<DiscoveredLanPeer[]>;
  listInboundTrustedPeers(): Promise<TrustedPeerSummaryDto[]>;
  listPendingPairChallenges?(): Promise<PendingPairChallenge[]>;
  approvePairChallenge(params: ApprovePairChallengeParams): Promise<TrustedPeerSummaryDto>;
  denyPairChallenge(challengeId: string): Promise<boolean>;
  revokeInboundPeer(deviceId: string): Promise<boolean>;
  listRemotePeers(): Promise<OutboundRemotePeerRecord[]>;
  pairRemotePeer(params: PairRemotePeerParams): Promise<PairRequestOutcome>;
  pollRemotePair(params: PollRemotePairParams): Promise<PollRemotePairResultDto>;
  removeRemotePeer(deviceId: string): Promise<boolean>;
  remoteProxyStatus(deviceId: string): Promise<RemotePeerHttpResponse>;
  remoteProxyAction(params: RemoteProxyActionParams): Promise<RemotePeerHttpResponse>;
  remoteProxyValidatePatch(params: RemoteProxyValidatePatchParams): Promise<RemotePeerHttpResponse>;
  remoteProxyStagePatch(params: RemoteProxyStagePatchParams): Promise<RemotePeerHttpResponse>;
  remoteProxySaveDraft(params: RemoteProxySaveDraftParams): Promise<RemotePeerHttpResponse>;

  // AI-6 Recovery Arbiter Sync
  notifyAi6RecoveryState(params: {
    instanceId: string;
    grantId: string;
    active: boolean;
  }): Promise<void>;

  // P4-7d: Local-UI-only SQ Hard-Lock, Fallback Manual Input, Recent 10 Traces, Campaign Ledger & WebView Sim Bridge
  setLocale?(locale: string): Promise<void>;
  setActiveInstance?(instanceId: string): Promise<void>;
  updateSqPolicy?(policy: SqRefillPolicy): Promise<SqRefillPolicy>;
  updateFallbackInputPolicy?(enabled: boolean): Promise<boolean>;
  updateLocalWebhook?(url: string | null): Promise<string | null>;
  getRecentTraces?(limit?: number): Promise<BattleTraceSummary[]>;
  getCampaignLedger?(): Promise<CampaignLedger>;
  resetCampaignLedger?(campaignId?: string): Promise<CampaignLedger>;
  replySimulation?(payload: AgentSimReplyPayload): Promise<boolean | void>;
  remoteProxyTraces?(deviceId: string): Promise<RemotePeerHttpResponse>;
  remoteProxyLedger?(deviceId: string): Promise<RemotePeerHttpResponse>;
  remoteProxyRecovery?(params: {
    deviceId: string;
    action: RecoveryActionKind;
    expectedSceneEpoch: number;
    controlEpoch?: number;
    buttonIndex?: number;
    expectedProfileId?: string;
    expectedRegion?: string;
  }): Promise<RemotePeerHttpResponse>;
}

const TAURI_REQUIRED_ERROR =
  'AGENT_CONSOLE_HOST_REQUIRED: Agent Console requires the FGAA Tauri desktop/Android host.';

function invokeHost<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    return Promise.reject(new Error(TAURI_REQUIRED_ERROR));
  }
  return invoke<T>(command, args);
}

const tauriAgentConsoleBridge: AgentConsoleBridgeAdapter = {
  getStatus: (instanceId) =>
    invokeHost<AgentConsoleStatusDto>('fgaa_agent_console_status', {
      ...(instanceId !== undefined ? { instanceId } : {}),
    }),
  getSettings: () => invokeHost<AgentConsoleSettings>('fgaa_agent_console_get_settings'),
  updateSettings: (settings, screenshotSettings) =>
    invokeHost<AgentConsoleStatusDto>('fgaa_agent_console_update_settings', {
      settings,
      ...(screenshotSettings !== undefined ? { screenshotSettings } : {}),
    }),
  updateScreenshotSettings: (screenshotSettings) =>
    invokeHost<ScreenshotGateSettings>('fgaa_agent_console_update_screenshot_settings', {
      screenshotSettings,
    }),
  start: () => invokeHost<AgentConsoleStatusDto>('fgaa_agent_console_start'),
  stop: () => invokeHost<AgentConsoleStatusDto>('fgaa_agent_console_stop'),
  restart: () => invokeHost<AgentConsoleStatusDto>('fgaa_agent_console_restart'),
  localInterfaces: () => invokeHost<LocalInterfaceInfo[]>('fgaa_agent_console_local_interfaces'),

  listSessions: () => invokeHost<SessionSummary[]>('fgaa_agent_console_list_sessions'),
  createSession: (params) =>
    invokeHost<CreatedSessionDto>('fgaa_agent_console_create_session', {
      label: params.label,
      ...(params.role !== undefined ? { role: params.role } : {}),
      ...(params.capabilities !== undefined ? { capabilities: params.capabilities } : {}),
      ...(params.capabilities?.allowDeclarativeBatchStart !== undefined
        ? { allowDeclarativeBatchStart: params.capabilities.allowDeclarativeBatchStart }
        : {}),
      ...(params.capabilities?.allowFallbackInput !== undefined
        ? { allowFallbackInput: params.capabilities.allowFallbackInput }
        : {}),
      ...(params.ttl !== undefined ? { ttl: params.ttl } : {}),
    }),
  rotateSession: (sessionId) =>
    invokeHost<CreatedSessionDto>('fgaa_agent_console_rotate_session', { sessionId }),
  revokeSession: (sessionId) =>
    invokeHost<boolean>('fgaa_agent_console_revoke_session', { sessionId }),
  revokeAllSessions: () => invokeHost<number>('fgaa_agent_console_revoke_all_sessions'),
  listMcpClients: () => invokeHost<McpClientSummaryDto[]>('fgaa_agent_console_list_mcp_clients'),
  createMcpClient: (params) => {
    const resolvedHours =
      params.ttlHours !== undefined
        ? params.ttlHours
        : params.expiresInHours !== undefined
          ? params.expiresInHours
          : params.ttl !== undefined
            ? ttlToMcpHours(params.ttl)
            : undefined;
    return invokeHost<CreatedMcpClientDto>('fgaa_agent_console_create_mcp_client', {
      label: params.label,
      ...(params.role !== undefined ? { role: params.role } : {}),
      ...(params.capabilities !== undefined ? { capabilities: params.capabilities } : {}),
      ...(params.allowedNamespaces !== undefined
        ? { allowedNamespaces: params.allowedNamespaces }
        : {}),
      ...(params.ttl !== undefined ? { ttl: params.ttl } : {}),
      ...(resolvedHours !== undefined
        ? { ttlHours: resolvedHours, expiresInHours: resolvedHours }
        : {}),
    });
  },
  revokeMcpClient: (clientId) =>
    invokeHost<boolean>('fgaa_agent_console_revoke_mcp_client', { clientId }),
  updateAuthorization: (params) =>
    invokeHost<void>('fgaa_agent_console_update_authorization', {
      kind: params.kind,
      id: params.id,
      ...(params.label !== undefined ? { label: params.label } : {}),
      ...(params.ttl !== undefined ? { ttl: params.ttl } : {}),
    }),

  localTakeover: (instanceId) =>
    invokeHost<LocalRevocationReport>('fgaa_agent_console_local_takeover', {
      ...(instanceId !== undefined ? { instanceId } : {}),
    }),
  localEmergencyStop: (instanceId) =>
    invokeHost<LocalRevocationReport>('fgaa_agent_console_local_emergency_stop', {
      ...(instanceId !== undefined ? { instanceId } : {}),
    }),
  getRuntimeSnapshot: (instanceId) =>
    invokeHost<RuntimeSnapshotDto>('fgaa_agent_console_get_runtime_snapshot', {
      ...(instanceId !== undefined ? { instanceId } : {}),
    }),

  listDrafts: () => invokeHost<AgentDraftRecord[]>('fgaa_agent_console_list_drafts'),
  getDraft: (draftId) => invokeHost<AgentDraftRecord | null>('fgaa_agent_console_get_draft', { draftId }),
  rejectDraft: (draftId) => invokeHost<boolean>('fgaa_agent_console_reject_draft', { draftId }),
  promoteDraft: (params) =>
    invokeHost<PromoteDraftResultDto>('fgaa_agent_console_promote_draft', {
      draftId: params.draftId,
      ...(params.entryId !== undefined ? { entryId: params.entryId } : {}),
      ...(params.entryName !== undefined ? { entryName: params.entryName } : {}),
    }),
  getAuditSummary: (limit) =>
    invokeHost<AuditSummaryDto>('fgaa_agent_console_get_audit_summary', {
      ...(limit !== undefined ? { limit } : {}),
    }),

  scanLanPeers: (timeoutMs) =>
    invokeHost<DiscoveredLanPeer[]>('fgaa_agent_console_scan_lan_peers', {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  listInboundTrustedPeers: () =>
    invokeHost<TrustedPeerSummaryDto[]>('fgaa_agent_console_list_inbound_trusted_peers'),
  approvePairChallenge: (params) =>
    invokeHost<TrustedPeerSummaryDto>('fgaa_agent_console_approve_pair_challenge', {
      challengeId: params.challengeId,
      verifyCode: params.verifyCode,
      ...(params.grantedRole !== undefined ? { grantedRole: params.grantedRole } : {}),
      ...(params.grantedCapabilities !== undefined
        ? { grantedCapabilities: params.grantedCapabilities }
        : {}),
      ...(params.peerIp !== undefined ? { peerIp: params.peerIp } : {}),
      ...(params.peerPort !== undefined ? { peerPort: params.peerPort } : {}),
    }),
  denyPairChallenge: (challengeId) =>
    invokeHost<boolean>('fgaa_agent_console_deny_pair_challenge', { challengeId }),
  revokeInboundPeer: (deviceId) =>
    invokeHost<boolean>('fgaa_agent_console_revoke_inbound_peer', { deviceId }),
  listRemotePeers: () =>
    invokeHost<OutboundRemotePeerRecord[]>('fgaa_agent_console_list_remote_peers'),
  pairRemotePeer: (params) =>
    invokeHost<PairRequestOutcome>('fgaa_agent_console_pair_remote_peer', {
      ip: params.ip,
      port: params.port,
      ...(params.requestedRole !== undefined ? { requestedRole: params.requestedRole } : {}),
    }),
  pollRemotePair: (params) =>
    invokeHost<PollRemotePairResultDto>('fgaa_agent_console_poll_remote_pair', {
      ip: params.ip,
      port: params.port,
      challengeId: params.challengeId,
      deviceId: params.deviceId,
      deviceName: params.deviceName,
      platform: params.platform,
      ...(params.requestedRole !== undefined ? { requestedRole: params.requestedRole } : {}),
      ...(params.expectedProfileId !== undefined
        ? { expectedProfileId: params.expectedProfileId }
        : {}),
      ...(params.expectedRegion !== undefined ? { expectedRegion: params.expectedRegion } : {}),
    }),
  removeRemotePeer: (deviceId) =>
    invokeHost<boolean>('fgaa_agent_console_remove_remote_peer', { deviceId }),
  remoteProxyStatus: (deviceId) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_status', { deviceId }),
  remoteProxyAction: (params) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_action', {
      deviceId: params.deviceId,
      action: params.action,
      ...(params.payload !== undefined ? { payload: params.payload } : {}),
      ...(params.expectedProfileId !== undefined
        ? { expectedProfileId: params.expectedProfileId }
        : {}),
      ...(params.expectedRegion !== undefined ? { expectedRegion: params.expectedRegion } : {}),
    }),
  remoteProxyValidatePatch: (params) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_validate_patch', {
      deviceId: params.deviceId,
      patchPayload: params.patchPayload,
      ...(params.expectedProfileId !== undefined
        ? { expectedProfileId: params.expectedProfileId }
        : {}),
      ...(params.expectedRegion !== undefined ? { expectedRegion: params.expectedRegion } : {}),
    }),
  remoteProxyStagePatch: (params) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_stage_patch', {
      deviceId: params.deviceId,
      stagePayload: params.stagePayload,
      ...(params.expectedProfileId !== undefined
        ? { expectedProfileId: params.expectedProfileId }
        : {}),
      ...(params.expectedRegion !== undefined ? { expectedRegion: params.expectedRegion } : {}),
    }),
  remoteProxySaveDraft: (params) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_save_draft', {
      deviceId: params.deviceId,
      draftPayload: params.draftPayload,
      ...(params.expectedProfileId !== undefined
        ? { expectedProfileId: params.expectedProfileId }
        : {}),
      ...(params.expectedRegion !== undefined ? { expectedRegion: params.expectedRegion } : {}),
    }),

  notifyAi6RecoveryState: (params) =>
    invokeHost<void>('fgaa_ai_notify_recovery_state', {
      instanceId: params.instanceId,
      grantId: params.grantId,
      active: params.active,
    }),

  setLocale: async (locale) => {
    if (!isTauri()) return;
    await invoke<string>('fgaa_agent_console_set_locale', { locale });
  },

  setActiveInstance: async (instanceId) => {
    if (!isTauri()) return;
    const trimmed = instanceId.trim();
    if (!trimmed) return;
    try {
      await invoke<void>('fgaa_agent_console_set_active_instance', { instanceId: trimmed });
    } catch {
      // Best-effort sync; ignore transient startup/host errors
    }
  },

  updateSqPolicy: (policy) =>
    invokeHost<SqRefillPolicy>('fgaa_agent_console_update_sq_policy', {
      allowSqRefill: policy.allowSqRefill,
    }),
  updateFallbackInputPolicy: (enabled) =>
    invokeHost<boolean>('fgaa_agent_console_update_fallback_input_policy', { enabled }),
  updateLocalWebhook: (url) =>
    invokeHost<string | null>('fgaa_agent_console_update_local_webhook', { url }),
  getRecentTraces: (limit) =>
    invokeHost<BattleTraceSummary[]>('fgaa_agent_console_get_recent_traces', {
      ...(limit !== undefined ? { limit } : {}),
    }),
  getCampaignLedger: () =>
    invokeHost<CampaignLedger>('fgaa_agent_console_get_campaign_ledger'),
  resetCampaignLedger: (campaignId) =>
    invokeHost<CampaignLedger>('fgaa_agent_console_reset_campaign_ledger', {
      ...(campaignId !== undefined ? { campaignId } : {}),
    }),
  replySimulation: (payload) =>
    invokeHost<boolean>('fgaa_agent_console_sim_reply', {
      requestId: payload.requestId,
      ok: payload.ok,
      ...(payload.result !== undefined ? { result: payload.result } : {}),
      ...(payload.error !== undefined ? { error: payload.error } : {}),
    }),
  remoteProxyTraces: (deviceId) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_traces', { deviceId }),
  remoteProxyLedger: (deviceId) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_ledger', { deviceId }),
  remoteProxyRecovery: (params) =>
    invokeHost<RemotePeerHttpResponse>('fgaa_agent_console_remote_proxy_recovery', {
      deviceId: params.deviceId,
      action: params.action,
      expectedSceneEpoch: params.expectedSceneEpoch,
      ...(params.controlEpoch !== undefined ? { controlEpoch: params.controlEpoch } : {}),
      ...(params.buttonIndex !== undefined ? { buttonIndex: params.buttonIndex } : {}),
      ...(params.expectedProfileId !== undefined
        ? { expectedProfileId: params.expectedProfileId }
        : {}),
      ...(params.expectedRegion !== undefined ? { expectedRegion: params.expectedRegion } : {}),
    }),
};

let overrideAdapter: AgentConsoleBridgeAdapter | null = null;

declare global {
  interface Window {
    __FGAA_AGENT_CONSOLE_BRIDGE__?: AgentConsoleBridgeAdapter;
  }
}

export function setAgentConsoleBridgeAdapter(adapter: AgentConsoleBridgeAdapter | null): void {
  overrideAdapter = adapter;
}

export function getAgentConsoleBridgeAdapter(): AgentConsoleBridgeAdapter {
  if (overrideAdapter) return overrideAdapter;
  if (typeof window !== 'undefined' && window.__FGAA_AGENT_CONSOLE_BRIDGE__) {
    return window.__FGAA_AGENT_CONSOLE_BRIDGE__;
  }
  return tauriAgentConsoleBridge;
}

export interface AgentConsoleBridgeClient extends AgentConsoleBridgeAdapter {
  updateAuthorization(params: UpdateAuthorizationParams): Promise<void>;
  setLocale(locale: string): Promise<void>;
  setActiveInstance(instanceId: string): Promise<void>;
  updateSqPolicy(policy: SqRefillPolicy): Promise<SqRefillPolicy>;
  updateFallbackInputPolicy(enabled: boolean): Promise<boolean>;
  updateLocalWebhook(url: string | null): Promise<string | null>;
  getRecentTraces(limit?: number): Promise<BattleTraceSummary[]>;
  getCampaignLedger(): Promise<CampaignLedger>;
  resetCampaignLedger(campaignId?: string): Promise<CampaignLedger>;
  replySimulation(payload: AgentSimReplyPayload): Promise<boolean | void>;
  remoteProxyTraces(deviceId: string): Promise<RemotePeerHttpResponse>;
  remoteProxyLedger(deviceId: string): Promise<RemotePeerHttpResponse>;
  remoteProxyRecovery(params: {
    deviceId: string;
    action: RecoveryActionKind;
    expectedSceneEpoch: number;
    controlEpoch?: number;
    buttonIndex?: number;
    expectedProfileId?: string;
    expectedRegion?: string;
  }): Promise<RemotePeerHttpResponse>;
}

export const agentConsoleBridge: AgentConsoleBridgeClient = {
  getStatus: (instanceId) => getAgentConsoleBridgeAdapter().getStatus(instanceId),
  getSettings: () => getAgentConsoleBridgeAdapter().getSettings(),
  updateSettings: (settings, screenshotSettings) =>
    getAgentConsoleBridgeAdapter().updateSettings(settings, screenshotSettings),
  updateScreenshotSettings: (screenshotSettings) =>
    getAgentConsoleBridgeAdapter().updateScreenshotSettings(screenshotSettings),
  start: () => getAgentConsoleBridgeAdapter().start(),
  stop: () => getAgentConsoleBridgeAdapter().stop(),
  restart: () => getAgentConsoleBridgeAdapter().restart(),
  localInterfaces: () => getAgentConsoleBridgeAdapter().localInterfaces(),
  listSessions: () => getAgentConsoleBridgeAdapter().listSessions(),
  createSession: async (params) =>
    normalizeCreatedSession(await getAgentConsoleBridgeAdapter().createSession(params)),
  rotateSession: async (sessionId) =>
    normalizeCreatedSession(await getAgentConsoleBridgeAdapter().rotateSession(sessionId)),
  revokeSession: (sessionId) => getAgentConsoleBridgeAdapter().revokeSession(sessionId),
  revokeAllSessions: () => getAgentConsoleBridgeAdapter().revokeAllSessions(),
  listMcpClients: () => getAgentConsoleBridgeAdapter().listMcpClients(),
  createMcpClient: (params) => getAgentConsoleBridgeAdapter().createMcpClient(params),
  revokeMcpClient: (clientId) => getAgentConsoleBridgeAdapter().revokeMcpClient(clientId),
  updateAuthorization: (params) => {
    const adapter = getAgentConsoleBridgeAdapter();
    if (adapter.updateAuthorization) {
      return adapter.updateAuthorization(params);
    }
    if (!isTauri() && adapter !== tauriAgentConsoleBridge) {
      return Promise.resolve();
    }
    return tauriAgentConsoleBridge.updateAuthorization!(params);
  },
  localTakeover: (instanceId) => getAgentConsoleBridgeAdapter().localTakeover(instanceId),
  localEmergencyStop: (instanceId) => getAgentConsoleBridgeAdapter().localEmergencyStop(instanceId),
  getRuntimeSnapshot: (instanceId) => getAgentConsoleBridgeAdapter().getRuntimeSnapshot(instanceId),
  listDrafts: () => getAgentConsoleBridgeAdapter().listDrafts(),
  getDraft: (draftId) => getAgentConsoleBridgeAdapter().getDraft(draftId),
  rejectDraft: (draftId) => getAgentConsoleBridgeAdapter().rejectDraft(draftId),
  promoteDraft: (params) => getAgentConsoleBridgeAdapter().promoteDraft(params),
  getAuditSummary: (limit) => getAgentConsoleBridgeAdapter().getAuditSummary(limit),
  scanLanPeers: (timeoutMs) => getAgentConsoleBridgeAdapter().scanLanPeers(timeoutMs),
  listInboundTrustedPeers: () => getAgentConsoleBridgeAdapter().listInboundTrustedPeers(),
  listPendingPairChallenges: () => {
    const adapter = getAgentConsoleBridgeAdapter();
    return adapter.listPendingPairChallenges ? adapter.listPendingPairChallenges() : Promise.resolve([]);
  },
  approvePairChallenge: (params) => getAgentConsoleBridgeAdapter().approvePairChallenge(params),
  denyPairChallenge: (challengeId) => getAgentConsoleBridgeAdapter().denyPairChallenge(challengeId),
  revokeInboundPeer: (deviceId) => getAgentConsoleBridgeAdapter().revokeInboundPeer(deviceId),
  listRemotePeers: () => getAgentConsoleBridgeAdapter().listRemotePeers(),
  pairRemotePeer: (params) => getAgentConsoleBridgeAdapter().pairRemotePeer(params),
  pollRemotePair: (params) => getAgentConsoleBridgeAdapter().pollRemotePair(params),
  removeRemotePeer: (deviceId) => getAgentConsoleBridgeAdapter().removeRemotePeer(deviceId),
  remoteProxyStatus: (deviceId) => getAgentConsoleBridgeAdapter().remoteProxyStatus(deviceId),
  remoteProxyAction: (params) => getAgentConsoleBridgeAdapter().remoteProxyAction(params),
  remoteProxyValidatePatch: (params) =>
    getAgentConsoleBridgeAdapter().remoteProxyValidatePatch(params),
  remoteProxyStagePatch: (params) => getAgentConsoleBridgeAdapter().remoteProxyStagePatch(params),
  remoteProxySaveDraft: (params) => getAgentConsoleBridgeAdapter().remoteProxySaveDraft(params),
  notifyAi6RecoveryState: (params) =>
    getAgentConsoleBridgeAdapter().notifyAi6RecoveryState(params),
  setLocale: async (locale) => {
    const adapter = getAgentConsoleBridgeAdapter();
    if (adapter.setLocale) {
      await adapter.setLocale(locale);
      return;
    }
    if (!isTauri()) return;
    await tauriAgentConsoleBridge.setLocale!(locale);
  },
  setActiveInstance: async (instanceId) => {
    const trimmed = instanceId.trim();
    if (!trimmed) return;
    const adapter = getAgentConsoleBridgeAdapter();
    if (adapter.setActiveInstance) {
      try {
        await adapter.setActiveInstance(trimmed);
      } catch {
        // Best-effort sync; swallow errors silently
      }
      return;
    }
    if (!isTauri()) return;
    await tauriAgentConsoleBridge.setActiveInstance!(trimmed);
  },
  updateSqPolicy: (policy) => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.updateSqPolicy ?? tauriAgentConsoleBridge.updateSqPolicy!)(policy);
  },
  updateFallbackInputPolicy: (enabled) => {
    const adapter = getAgentConsoleBridgeAdapter();
    if (adapter.updateFallbackInputPolicy) {
      return adapter.updateFallbackInputPolicy(enabled);
    }
    if (!isTauri() && adapter !== tauriAgentConsoleBridge) {
      return Promise.resolve(Boolean(enabled));
    }
    return tauriAgentConsoleBridge.updateFallbackInputPolicy!(enabled);
  },
  updateLocalWebhook: (url) => {
    const adapter = getAgentConsoleBridgeAdapter();
    if (adapter.updateLocalWebhook) {
      return adapter.updateLocalWebhook(url);
    }
    if (!isTauri() && adapter !== tauriAgentConsoleBridge) {
      const trimmed = typeof url === 'string' ? url.trim() : '';
      return Promise.resolve(trimmed ? trimmed : null);
    }
    return tauriAgentConsoleBridge.updateLocalWebhook!(url);
  },
  getRecentTraces: (limit) => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.getRecentTraces ?? tauriAgentConsoleBridge.getRecentTraces!)(limit);
  },
  getCampaignLedger: () => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.getCampaignLedger ?? tauriAgentConsoleBridge.getCampaignLedger!)();
  },
  resetCampaignLedger: (campaignId) => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.resetCampaignLedger ?? tauriAgentConsoleBridge.resetCampaignLedger!)(campaignId);
  },
  replySimulation: (payload) => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.replySimulation ?? tauriAgentConsoleBridge.replySimulation!)(payload);
  },
  remoteProxyTraces: (deviceId) => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.remoteProxyTraces ?? tauriAgentConsoleBridge.remoteProxyTraces!)(deviceId);
  },
  remoteProxyLedger: (deviceId) => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.remoteProxyLedger ?? tauriAgentConsoleBridge.remoteProxyLedger!)(deviceId);
  },
  remoteProxyRecovery: (params) => {
    const adapter = getAgentConsoleBridgeAdapter();
    return (adapter.remoteProxyRecovery ?? tauriAgentConsoleBridge.remoteProxyRecovery!)(params);
  },
};
