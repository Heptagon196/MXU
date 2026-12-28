import { create } from 'zustand';
import { agentConsoleBridge } from './agentConsoleBridge';
import type {
  BattleTraceSummary,
  CampaignLedger,
  OutboundRemotePeerRecord,
  RecoveryActionKind,
  RemoteControlAction,
  RemotePeerHttpResponse,
  SessionRole,
} from './types';

export type PiExecutionTarget =
  | { kind: 'local' }
  | {
      kind: 'remote_peer';
      peerId: string;
      deviceId: string;
      deviceName: string;
      role: SessionRole;
      ip: string;
      port: number;
      expectedProfileId: string | null;
      expectedRegion: string | null;
    };

export interface ProfileRegionPair {
  profileId: string | null | undefined;
  region: string | null | undefined;
}

export interface RemoteTargetSnapshotInfo {
  profileId: string | null;
  region: string | null;
  status: string | null;
  runId: string | null;
  controlEpoch: number | null;
  runConfigRevision: number | null;
  endpointIp: string;
  endpointPort: number;
  rediscoveredViaIpDrift: boolean;
  fetchedAt: string;
  rawBody: Record<string, unknown>;
}

export interface ProfileAlignmentResult {
  aligned: boolean;
  code?: 'PROFILE_REGION_MISMATCH' | 'REMOTE_PROFILE_UNKNOWN';
  message?: string;
  localProfileId: string;
  localRegion: string;
  remoteProfileId: string | null;
  remoteRegion: string | null;
}

export class ProfileRegionMismatchError extends Error {
  readonly code = 'PROFILE_REGION_MISMATCH' as const;
  readonly localProfileId: string;
  readonly localRegion: string;
  readonly remoteProfileId: string | null;
  readonly remoteRegion: string | null;

  constructor(result: ProfileAlignmentResult) {
    super(
      result.message ??
        `PROFILE_REGION_MISMATCH: Local (${result.localProfileId}, ${result.localRegion}) does not match remote (${result.remoteProfileId ?? 'unknown'}, ${result.remoteRegion ?? 'unknown'})`,
    );
    this.name = 'ProfileRegionMismatchError';
    this.localProfileId = result.localProfileId;
    this.localRegion = result.localRegion;
    this.remoteProfileId = result.remoteProfileId;
    this.remoteRegion = result.remoteRegion;
  }
}

const REGION_ALIASES: Record<string, string> = {
  cn: 'CN',
  jp: 'JP',
  'jp bfgo': 'JP',
  en: 'NA',
  'en bfgo': 'NA',
  na: 'NA',
  us: 'NA',
  tw: 'TW',
  kr: 'KR',
};

export function normalizeRegionCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const key = trimmed.toLowerCase().replace(/\s+/g, ' ');
  return REGION_ALIASES[key] ?? trimmed.toUpperCase();
}

function normalizeProfileId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Evaluates T29 `(profileId, region)` alignment between the PC Brain's active profile
 * and the remote LAN Android executor's active snapshot.
 */
export function evaluateRemoteProfileAlignment(
  localProfile: ProfileRegionPair,
  remoteSnapshot: ProfileRegionPair | null | undefined,
): ProfileAlignmentResult {
  const localProfileId = normalizeProfileId(localProfile.profileId) ?? '';
  const localRegion = normalizeRegionCode(localProfile.region) ?? '';
  const remoteProfileId = normalizeProfileId(remoteSnapshot?.profileId);
  const remoteRegion = normalizeRegionCode(remoteSnapshot?.region);

  if (!localProfileId || !localRegion) {
    return {
      aligned: false,
      code: 'PROFILE_REGION_MISMATCH',
      message:
        'PROFILE_REGION_MISMATCH: Local PC profileId or region is missing; refusing remote write.',
      localProfileId,
      localRegion,
      remoteProfileId,
      remoteRegion,
    };
  }

  const profileDiffers =
    remoteProfileId !== null && remoteProfileId.toLowerCase() !== localProfileId.toLowerCase();
  const regionDiffers = remoteRegion !== null && remoteRegion !== localRegion;

  if (profileDiffers || regionDiffers) {
    return {
      aligned: false,
      code: 'PROFILE_REGION_MISMATCH',
      message: `PROFILE_REGION_MISMATCH: Local PC (${localProfileId}, ${localRegion}) != remote Android (${remoteProfileId ?? 'unknown'}, ${remoteRegion ?? 'unknown'}). Cross-account writes are blocked.`,
      localProfileId,
      localRegion,
      remoteProfileId,
      remoteRegion,
    };
  }

  if (remoteProfileId === null || remoteRegion === null) {
    return {
      aligned: false,
      code: 'REMOTE_PROFILE_UNKNOWN',
      message:
        'REMOTE_PROFILE_UNKNOWN: Remote peer has not reported both profileId and region yet.',
      localProfileId,
      localRegion,
      remoteProfileId,
      remoteRegion,
    };
  }

  return {
    aligned: true,
    localProfileId,
    localRegion,
    remoteProfileId,
    remoteRegion,
  };
}

/**
 * Strict T29 guard: throws `ProfileRegionMismatchError` (`code: 'PROFILE_REGION_MISMATCH'`)
 * whenever the local PC `(profileId, region)` does not match the remote Android instance.
 */
export function assertRemoteProfileAlignment(
  localProfile: ProfileRegionPair,
  remoteSnapshot: ProfileRegionPair | null | undefined,
  options?: { allowUnknownRemote?: boolean },
): ProfileAlignmentResult {
  const result = evaluateRemoteProfileAlignment(localProfile, remoteSnapshot);
  if (result.aligned) {
    return result;
  }
  if (result.code === 'REMOTE_PROFILE_UNKNOWN' && options?.allowUnknownRemote) {
    return result;
  }
  throw new ProfileRegionMismatchError({
    ...result,
    code: 'PROFILE_REGION_MISMATCH',
    message:
      result.code === 'REMOTE_PROFILE_UNKNOWN'
        ? `PROFILE_REGION_MISMATCH: Remote peer profile/region is unknown (${result.remoteProfileId ?? 'null'}, ${result.remoteRegion ?? 'null'}); refusing remote write for (${result.localProfileId}, ${result.localRegion}).`
        : result.message,
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function readStringField(obj: Record<string, unknown> | null, key: string): string | null {
  if (!obj) return null;
  const val = obj[key];
  if (typeof val === 'string' && val.trim().length > 0) {
    return val.trim();
  }
  return null;
}

function readNumberField(obj: Record<string, unknown> | null, key: string): number | null {
  if (!obj) return null;
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

export function extractRemoteSnapshotInfo(
  response: RemotePeerHttpResponse,
  nowIso = new Date().toISOString(),
): RemoteTargetSnapshotInfo {
  const body = asRecord(response.body) ?? {};
  const snapshot = asRecord(body.snapshot) ?? body;
  const epochs = asRecord(snapshot.epochs) ?? asRecord(body.epochs);

  return {
    profileId: readStringField(snapshot, 'profileId') ?? readStringField(body, 'profileId'),
    region: readStringField(snapshot, 'region') ?? readStringField(body, 'region'),
    status: readStringField(snapshot, 'status') ?? readStringField(body, 'status'),
    runId: readStringField(snapshot, 'runId') ?? readStringField(body, 'runId'),
    controlEpoch: readNumberField(epochs, 'controlEpoch'),
    runConfigRevision: readNumberField(epochs, 'runConfigRevision'),
    endpointIp: response.endpointIp,
    endpointPort: response.endpointPort,
    rediscoveredViaIpDrift: response.rediscoveredViaIpDrift,
    fetchedAt: nowIso,
    rawBody: body,
  };
}

export async function fetchRemoteTargetStatus(
  deviceId: string,
): Promise<RemoteTargetSnapshotInfo> {
  const response = await agentConsoleBridge.remoteProxyStatus(deviceId);
  return extractRemoteSnapshotInfo(response);
}

/**
 * Fetches recent pure-text BattleTrace summaries from a paired LAN peer (read-only).
 */
export async function fetchRemoteRecentTraces(deviceId: string): Promise<BattleTraceSummary[]> {
  const response = await agentConsoleBridge.remoteProxyTraces(deviceId);
  const body = asRecord(response.body);
  const items = Array.isArray(body?.traces)
    ? body.traces
    : Array.isArray(body?.items)
      ? body.items
      : [];
  return items as BattleTraceSummary[];
}

/**
 * Fetches the cross-restart campaign ledger from a paired LAN peer (read-only).
 */
export async function fetchRemoteCampaignLedger(deviceId: string): Promise<CampaignLedger | null> {
  const response = await agentConsoleBridge.remoteProxyLedger(deviceId);
  const body = asRecord(response.body);
  const ledger = asRecord(body?.ledger) ?? body;
  if (!ledger || typeof ledger.campaignId !== 'string') {
    return null;
  }
  return ledger as unknown as CampaignLedger;
}

/**
 * Dispatches a `sceneEpoch`-bound enum recovery action (`dismiss_modal`, `retry_support`,
 * `withdraw_battle`) to a paired LAN peer, enforcing strict T29 `(profileId, region)` alignment.
 */
export async function executeRemoteRecoveryAction(params: {
  deviceId: string;
  action: RecoveryActionKind;
  expectedSceneEpoch: number;
  controlEpoch?: number;
  buttonIndex?: number;
  localProfile: ProfileRegionPair;
  remoteSnapshot?: ProfileRegionPair | null;
}): Promise<RemotePeerHttpResponse> {
  const resolvedRemote =
    params.remoteSnapshot !== undefined
      ? params.remoteSnapshot
      : await fetchRemoteTargetStatus(params.deviceId);
  const alignment = assertRemoteProfileAlignment(params.localProfile, resolvedRemote);

  return agentConsoleBridge.remoteProxyRecovery({
    deviceId: params.deviceId,
    action: params.action,
    expectedSceneEpoch: params.expectedSceneEpoch,
    ...(params.controlEpoch !== undefined ? { controlEpoch: params.controlEpoch } : {}),
    ...(params.buttonIndex !== undefined ? { buttonIndex: params.buttonIndex } : {}),
    expectedProfileId: alignment.localProfileId,
    expectedRegion: alignment.localRegion,
  });
}

export async function executeRemoteControlAction(params: {
  deviceId: string;
  action: RemoteControlAction;
  localProfile: ProfileRegionPair;
  remoteSnapshot?: ProfileRegionPair | null;
  payload?: Record<string, unknown>;
}): Promise<RemotePeerHttpResponse> {
  const resolvedRemote =
    params.remoteSnapshot !== undefined
      ? params.remoteSnapshot
      : await fetchRemoteTargetStatus(params.deviceId);
  const alignment = assertRemoteProfileAlignment(params.localProfile, resolvedRemote);

  return agentConsoleBridge.remoteProxyAction({
    deviceId: params.deviceId,
    action: params.action,
    payload: params.payload,
    expectedProfileId: alignment.localProfileId,
    expectedRegion: alignment.localRegion,
  });
}

export interface ValidateAndStageRemotePatchResult {
  ok: boolean;
  stage: 'validate' | 'stage';
  validationId: string | null;
  validationResponse: RemotePeerHttpResponse;
  stageResponse?: RemotePeerHttpResponse;
  error?: string;
}

/**
 * PC Brain -> LAN Android Executor patch workflow:
 * 1. Verifies strict T29 `(profileId, region)` alignment (blocks cross-account writes).
 * 2. Runs remote Dry-Run validation to obtain an immutable `validationId`.
 * 3. Stages the validated patch for the remote Android instance's next between-run boundary.
 */
export async function validateAndStageRemotePatch(params: {
  deviceId: string;
  localProfile: ProfileRegionPair;
  patchPayload: Record<string, unknown>;
  remoteSnapshot?: ProfileRegionPair | null;
  stageExtra?: Record<string, unknown>;
}): Promise<ValidateAndStageRemotePatchResult> {
  const resolvedRemote =
    params.remoteSnapshot !== undefined
      ? params.remoteSnapshot
      : await fetchRemoteTargetStatus(params.deviceId);
  const alignment = assertRemoteProfileAlignment(params.localProfile, resolvedRemote);

  const validationResponse = await agentConsoleBridge.remoteProxyValidatePatch({
    deviceId: params.deviceId,
    patchPayload: params.patchPayload,
    expectedProfileId: alignment.localProfileId,
    expectedRegion: alignment.localRegion,
  });

  const body = asRecord(validationResponse.body);
  const nestedValidation = asRecord(body?.validation);
  const validationId =
    readStringField(body, 'validationId') ?? readStringField(nestedValidation, 'validationId');

  if (validationResponse.status < 200 || validationResponse.status >= 300 || !validationId) {
    const error =
      readStringField(body, 'error') ??
      readStringField(body, 'message') ??
      `Remote validation failed (HTTP ${validationResponse.status})`;
    return {
      ok: false,
      stage: 'validate',
      validationId,
      validationResponse,
      error,
    };
  }

  const stageResponse = await agentConsoleBridge.remoteProxyStagePatch({
    deviceId: params.deviceId,
    stagePayload: {
      validationId,
      ...(params.stageExtra ?? {}),
    },
    expectedProfileId: alignment.localProfileId,
    expectedRegion: alignment.localRegion,
  });

  const stageBody = asRecord(stageResponse.body);
  const ok = stageResponse.status >= 200 && stageResponse.status < 300;
  return {
    ok,
    stage: 'stage',
    validationId,
    validationResponse,
    stageResponse,
    ...(!ok
      ? {
          error:
            readStringField(stageBody, 'error') ??
            readStringField(stageBody, 'message') ??
            `Remote stage failed (HTTP ${stageResponse.status})`,
        }
      : {}),
  };
}

export interface SaveRemoteDraftResult {
  ok: boolean;
  response: RemotePeerHttpResponse;
  error?: string;
}

/**
 * PC Brain -> LAN Android Executor draft submission (isolated `agent-drafts/`, T29 guarded).
 */
export async function saveRemoteDraft(params: {
  deviceId: string;
  localProfile: ProfileRegionPair;
  draftPayload: Record<string, unknown>;
  remoteSnapshot?: ProfileRegionPair | null;
}): Promise<SaveRemoteDraftResult> {
  const resolvedRemote =
    params.remoteSnapshot !== undefined
      ? params.remoteSnapshot
      : await fetchRemoteTargetStatus(params.deviceId);
  const alignment = assertRemoteProfileAlignment(params.localProfile, resolvedRemote);

  const response = await agentConsoleBridge.remoteProxySaveDraft({
    deviceId: params.deviceId,
    draftPayload: params.draftPayload,
    expectedProfileId: alignment.localProfileId,
    expectedRegion: alignment.localRegion,
  });

  const body = asRecord(response.body);
  const ok = response.status >= 200 && response.status < 300;
  return {
    ok,
    response,
    ...(!ok
      ? {
          error:
            readStringField(body, 'error') ??
            readStringField(body, 'message') ??
            `Remote draft save failed (HTTP ${response.status})`,
        }
      : {}),
  };
}

interface RemoteTargetState {
  target: PiExecutionTarget;
  remotePeers: OutboundRemotePeerRecord[];
  remoteSnapshot: RemoteTargetSnapshotInfo | null;
  loadingPeers: boolean;
  loadingSnapshot: boolean;
  lastError: string | null;
  selectLocal(): void;
  selectRemotePeer(peer: OutboundRemotePeerRecord): void;
  refreshRemotePeers(): Promise<OutboundRemotePeerRecord[]>;
  refreshSelectedTargetStatus(): Promise<RemoteTargetSnapshotInfo | null>;
  reset(): void;
}

export const useRemoteTargetStore = create<RemoteTargetState>((set, get) => ({
  target: { kind: 'local' },
  remotePeers: [],
  remoteSnapshot: null,
  loadingPeers: false,
  loadingSnapshot: false,
  lastError: null,

  selectLocal() {
    set({
      target: { kind: 'local' },
      remoteSnapshot: null,
      loadingSnapshot: false,
      lastError: null,
    });
  },

  selectRemotePeer(peer) {
    set({
      target: {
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
      remoteSnapshot: null,
      lastError: null,
    });
  },

  async refreshRemotePeers() {
    set({ loadingPeers: true });
    try {
      const rawPeers = await agentConsoleBridge.listRemotePeers();
      const peers = Array.isArray(rawPeers) ? rawPeers : [];
      const current = get().target;
      let nextTarget = current;
      let nextSnapshot = get().remoteSnapshot;
      if (current.kind === 'remote_peer') {
        const matched = peers.find((p) => p.deviceId === current.deviceId);
        if (!matched) {
          nextTarget = { kind: 'local' };
          nextSnapshot = null;
        } else {
          nextTarget = {
            kind: 'remote_peer',
            peerId: matched.deviceId,
            deviceId: matched.deviceId,
            deviceName: matched.deviceName,
            role: matched.grantedRole,
            ip: matched.ip,
            port: matched.port,
            expectedProfileId: matched.expectedProfileId,
            expectedRegion: matched.expectedRegion,
          };
        }
      }
      set({
        remotePeers: peers,
        target: nextTarget,
        remoteSnapshot: nextSnapshot,
        loadingPeers: false,
      });
      return peers;
    } catch {
      set({ loadingPeers: false });
      return get().remotePeers;
    }
  },

  async refreshSelectedTargetStatus() {
    const current = get().target;
    if (current.kind !== 'remote_peer') {
      set({ remoteSnapshot: null, loadingSnapshot: false, lastError: null });
      return null;
    }
    set({ loadingSnapshot: true, lastError: null });
    try {
      const snap = await fetchRemoteTargetStatus(current.deviceId);
      // Guard against target changing while in flight.
      const latest = get().target;
      if (latest.kind !== 'remote_peer' || latest.deviceId !== current.deviceId) {
        set({ loadingSnapshot: false });
        return null;
      }
      set({
        remoteSnapshot: snap,
        target: {
          ...latest,
          ip: snap.endpointIp || latest.ip,
          port: snap.endpointPort || latest.port,
        },
        loadingSnapshot: false,
        lastError: null,
      });
      return snap;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        remoteSnapshot: null,
        loadingSnapshot: false,
        lastError: msg,
      });
      return null;
    }
  },

  reset() {
    set({
      target: { kind: 'local' },
      remotePeers: [],
      remoteSnapshot: null,
      loadingPeers: false,
      loadingSnapshot: false,
      lastError: null,
    });
  },
}));
