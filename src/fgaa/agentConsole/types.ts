/**
 * Strict 1:1 TypeScript types matching Rust `src-tauri/src/agent_console/` DTOs
 * for P4-7 LAN Self-Describing Agent Console & PC <-> Android LAN Collaboration.
 */

export type BindScope = 'loopback' | 'lan';

export type SessionRole = 'observer' | 'tuner' | 'operator';

export type SessionTtl = 'until_app_exit' | 'hours24' | 'days7' | 'persistent';

export type DraftStatus = 'pending_review' | 'promoted' | 'discarded';

export type AuditChannel = 'security_control' | 'read_aggregate';

export type Freshness = 'live' | 'estimated' | 'stale' | 'unknown';

export type DataSource = 'engine_task_event' | 'host_maa_state' | 'derived' | 'unavailable';

export type RunLifecycleStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'stopping'
  | 'completed'
  | 'stopped'
  | 'attention'
  | 'failed';

export type PatchLifecycleState =
  | 'validated'
  | 'staging'
  | 'staged'
  | 'applying'
  | 'applied'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'superseded'
  | 'failed'
  | 'unknown';

export type RemoteControlAction =
  | 'pause'
  | 'resume'
  | 'finish_current_battle'
  | 'stop_queue_after_battle'
  | 'cancel_run';

export interface SessionCapabilities {
  allowAppleToggle: boolean;
  allowPreVerifiedPlanSwitch: boolean;
  allowSanitizedScreenshot: boolean;
  allowDeclarativeBatchStart?: boolean;
  allowFallbackInput?: boolean;
  /** @deprecated Removed screenshot count budget; kept optional for legacy payload compatibility only. */
  maxScreenshotCount?: number;
  /** @deprecated Removed screenshot window budget; kept optional for legacy payload compatibility only. */
  maxScreenshotWindowSecs?: number;
}

export const DEFAULT_SESSION_CAPABILITIES: SessionCapabilities = {
  allowAppleToggle: false,
  allowPreVerifiedPlanSwitch: false,
  allowSanitizedScreenshot: false,
  allowDeclarativeBatchStart: false,
  allowFallbackInput: false,
};

/**
 * Local-UI-only SQ refill toggle policy (P4-7d / T37).
 * Default hard-forbids Saint Quartz refill; external agents can NEVER enable SQ.
 */
export interface SqRefillPolicy {
  allowSqRefill: boolean;
}

export const DEFAULT_SQ_REFILL_POLICY: SqRefillPolicy = {
  allowSqRefill: false,
};

export type RecoveryActionKind = 'dismiss_modal' | 'retry_support' | 'withdraw_battle';

export interface TraceSnapshotHandle {
  snapshotId: string;
  kind: string;
  trigger: string;
  capturedAt: string;
  width?: number | null;
  height?: number | null;
  available: boolean;
}

export interface BattleTraceSupportSummary {
  servantId?: number | null;
  ceId?: number | null;
  skillsMaxed?: boolean | boolean[] | null;
  source?: string | null;
}

export interface BattleTraceSkillStep {
  wave?: number;
  turn?: number;
  actor?: string | number;
  skill?: string | number;
  target?: string | number | null;
}

export interface BattleTraceOrderChange {
  wave?: number;
  turn?: number;
  starting?: number;
  backup?: number;
}

export interface BattleTraceSummary {
  runId: string;
  runIndex: number;
  instanceId?: string | null;
  questId?: string | null;
  planId?: string | null;
  turnsActual: number;
  outcome: string;
  support?: BattleTraceSupportSummary | null;
  skillsExecuted: Array<string | BattleTraceSkillStep>;
  orderChange?: string | BattleTraceOrderChange | null;
  npAndStars?: Record<string, unknown> | Array<Record<string, unknown>> | null;
  anomalies: string[];
  availableSnapshots: TraceSnapshotHandle[];
  recordedAt: string;
}

export interface CampaignInterventionEntry {
  id?: string;
  occurredAt?: string;
  timestamp?: string;
  kind: string;
  instanceId?: string;
  runId?: string | null;
  summary?: string;
  detail?: string;
}

export interface CampaignLedger {
  schemaVersion?: number;
  campaignId: string;
  startedAt: string;
  updatedAt: string;
  totalRuns: number;
  runsByQuest: Record<string, number>;
  applesConsumed: Record<string, number>;
  sqConsumed: number;
  bondDeltas: Record<string, number>;
  materialDrops: Record<string, number>;
  ceDrops?: number;
  interventions: CampaignInterventionEntry[];
}

export interface ObservedModalButton {
  index: number;
  label: string;
}

export interface ObservedModal {
  modalType: string;
  title?: string | null;
  body?: string | null;
  buttons: ObservedModalButton[];
  sceneEpoch: number;
  stallSeconds?: number | null;
  availableSnapshotId?: string | null;
  observedAt: string;
}

export interface WatchdogStallInfo {
  stallSeconds: number;
  idlePolls: number;
  reason?: string | null;
  observedAt: string;
}

export interface DeviceHealthSnapshot {
  batteryPercent: number | null;
  isCharging: boolean | null;
  temperatureC: number | null;
  screenOn: boolean | null;
  gameProcessAlive: boolean | null;
  transportKind: string | null;
  screensaverActive?: boolean | null;
}

export interface ResourceFieldMeta {
  observedAt: string;
  freshness: Freshness;
}

export interface AccountResourcesSnapshot {
  currentAp: number | null;
  maxAp: number | null;
  commandSpells: number | null;
  qp: number | null;
  qpNearCap: boolean | null;
  manaPrisms: number | null;
  rarePrisms: number | null;
  sqBalance: number | null;
  applesByType: Record<string, number> | null;
  servantBoxUsed: number | null;
  servantBoxMax: number | null;
  ceBoxUsed: number | null;
  ceBoxMax: number | null;
  fieldMeta?: Record<string, ResourceFieldMeta>;
}

export interface AgentSimRequestEvent {
  requestId: string;
  payload?: Record<string, unknown>;
  bundle?: Record<string, unknown>;
  irPlan?: Record<string, unknown>;
  scenarios?: Array<Record<string, unknown>>;
  timeoutMs?: number;
}

export interface AgentSimReplyPayload {
  requestId: string;
  ok: boolean;
  result?: Record<string, unknown> | null;
  error?: string | null;
}

export interface ScreenshotGateSettings {
  enabled: boolean;
  /** @deprecated Pixel-bar masking removed; kept optional for legacy payload compatibility only. */
  redactTopBarPx?: number;
  /** @deprecated Pixel-bar masking removed; kept optional for legacy payload compatibility only. */
  redactNameBands?: boolean;
  maxFrameAgeMs: number;
}

export const DEFAULT_SCREENSHOT_GATE_SETTINGS: ScreenshotGateSettings = {
  enabled: false,
  maxFrameAgeMs: 5000,
};

export interface AgentConsoleSettings {
  enabled: boolean;
  scope: BindScope;
  port: number;
  bindInterfaceIp: string | null;
  allowedPrivateHostnames: string[];
  defaultRole: SessionRole;
  defaultTtl: SessionTtl;
  deviceId: string;
  deviceName: string;
  acceptingPairRequests: boolean;
  sqRefillPolicy?: SqRefillPolicy;
  fallbackInputEnabled?: boolean;
  localWebhookUrl?: string | null;
}

export interface LocalInterfaceInfo {
  name: string;
  ip: string;
  isLoopback: boolean;
  isPrivate: boolean;
}

export interface InstanceEpochs {
  controlEpoch: number;
  sceneEpoch: number;
  runConfigRevision: number;
  libraryRevision: number;
  connectionGeneration: number;
  boundarySeq: number;
}

export type ControlActor =
  | { kind: 'local_user' }
  | { kind: 'p45_approval'; approvalId: string }
  | { kind: 'ai6_recovery'; grantId: string }
  | { kind: 'external_session'; sessionId: string };

export type ControlState =
  | { state: 'idle' }
  | { state: 'normal' }
  | { state: 'external_paused'; sessionId: string; pausedAt: string }
  | { state: 'local_paused'; pausedAt: string }
  | { state: 'safety_paused'; reason: string; pausedAt: string }
  | { state: 'p45_approval'; approvalId: string; startedAt: string }
  | { state: 'ai6_recovery'; grantId: string; startedAt: string }
  | { state: 'local_takeover'; takenAt: string }
  | { state: 'stopping'; requestedBy: ControlActor; startedAt: string }
  | { state: 'finished' };

export interface StagedPatchSlot {
  patchId: string;
  sessionId: string;
  runId: string;
  controlEpoch: number;
  connectionGeneration: number;
  baseRunConfigRevision: number;
  candidateSha256: string;
  state: PatchLifecycleState;
  committedBoundarySeq: number | null;
  updatedAt: string;
}

export interface ArbiterInstanceSummary {
  instanceId: string;
  activeRunId: string | null;
  controlState: ControlState;
  epochs: InstanceEpochs;
  activeWriterSession: string | null;
  activeStagedPatch: StagedPatchSlot | null;
  stopQueueAfterBattle: boolean;
}

export interface LocalRevocationReport {
  instanceId: string;
  newControlEpoch: number;
  revokedWriterSession: string | null;
  cancelledPatchId: string | null;
  hostRevocationMicros: number;
}

export interface AgentConsoleStatusDto {
  enabled: boolean;
  running: boolean;
  scope: BindScope;
  configuredPort: number;
  actualPort: number;
  bindInterfaceIp: string | null;
  urls: string[];
  localInterfaces: LocalInterfaceInfo[];
  deviceId: string;
  deviceName: string;
  acceptingPairRequests: boolean;
  activeSessionCount: number;
  trustedPeerCount: number;
  remotePeerCount: number;
  screenshotSettings: ScreenshotGateSettings;
  sqRefillPolicy?: SqRefillPolicy;
  fallbackInputEnabled?: boolean;
  localWebhookUrl?: string | null;
  sqConsumedInCampaign?: number;
  knownSqBalance?: number | null;
  arbiterSummary: ArbiterInstanceSummary;
}

export interface SessionSummary {
  sessionId: string;
  label: string;
  role: SessionRole;
  capabilities: SessionCapabilities;
  ttl: SessionTtl;
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
  revokedAt: string | null;
  lastSeenAt: string | null;
  boundClientIp?: string | null;
  boundNetworkLabel?: string | null;
}

export type SessionSummaryDto = SessionSummary;

export interface CreatedSessionDto {
  summary: SessionSummary;
  token: string;
  csrfToken: string;
  sessionUrl: string;
  manualUrl: string;
  bearerApiBaseUrl: string;
  connectUrl?: string;
  shortBaseUrl?: string;
  recommendedPrompt: string;
}

export interface McpClientSummaryDto {
  clientId: string;
  label: string;
  role: SessionRole;
  capabilities: SessionCapabilities;
  allowedNamespaces: string[];
  ttl?: SessionTtl;
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
}

export interface CreatedMcpClientDto {
  clientId: string;
  label: string;
  role: SessionRole;
  capabilities: SessionCapabilities;
  allowedNamespaces: string[];
  token: string;
  mcpEndpointUrl: string;
}

export interface ObservedField<T> {
  value: T | null;
  observedAt: string | null;
  freshness: Freshness;
  source: DataSource;
  sequence: number | null;
}

export interface PatchStateSummary {
  patchId: string;
  state: PatchLifecycleState;
  boundarySeq: number | null;
  updatedAt: string;
}

export interface RunSnapshot {
  instanceId: string;
  connected: ObservedField<boolean>;
  runId: string | null;
  nativeTaskId: number | null;
  taskId: string | null;
  mode: string | null;
  profileId: string | null;
  region: string | null;
  status: RunLifecycleStatus;
  finishReason: string | null;
  stopAfterRun: ObservedField<boolean>;
  completedRuns: ObservedField<number>;
  refillsConsumed: ObservedField<number>;
  ceDrops: ObservedField<number>;
  currentAp: ObservedField<number>;
  appleInventory: ObservedField<unknown>;
  currentWave: ObservedField<number>;
  currentTurn: ObservedField<number>;
  lastBoundarySeq: number | null;
  lastPatchState: PatchStateSummary | null;
  activeModal?: ObservedModal | null;
  watchdogStall?: WatchdogStallInfo | null;
  deviceHealth?: ObservedField<DeviceHealthSnapshot>;
  accountResources?: ObservedField<AccountResourcesSnapshot>;
  epochs: InstanceEpochs;
  controlState: ControlState;
  lastSequence: number;
  updatedAt: string;
}

export interface RuntimeSnapshotDto {
  snapshot: RunSnapshot;
  arbiter: ArbiterInstanceSummary;
}

export interface AgentDraftRecord {
  draftId: string;
  sessionId: string;
  title: string;
  notes: string | null;
  basePresetId: string | null;
  baseLibraryRevision: number;
  validationId: string | null;
  candidateSha256: string;
  candidateBattleConfig: Record<string, unknown>;
  diffSummary: string[];
  createdAt: string;
  status: DraftStatus;
}

export interface PromoteDraftResultDto {
  draftId: string;
  entryId: string;
  entryName: string;
  libraryRevision: number;
}

export interface AuditEntry {
  seq: number;
  timestamp: string;
  channel: AuditChannel;
  action: string;
  outcome: string;
  statusCode: number;
  sessionId: string | null;
  actorKind: string;
  instanceId: string | null;
  runId: string | null;
  detail: string;
}

export interface AuditSummaryDto {
  auditPath: string;
  securityEvents: AuditEntry[];
  readAggregates: AuditEntry[];
}

export interface DiscoveredLanPeer {
  deviceId: string;
  deviceName: string;
  platform: string;
  ip: string;
  port: number;
  protocolVersion: number;
  acceptingPairRequests: boolean;
  transport: string;
  discoveredAt: string;
}

export interface TrustedPeerSummaryDto {
  deviceId: string;
  deviceName: string;
  platform: string;
  role: SessionRole;
  capabilities: SessionCapabilities;
  lastKnownIp: string | null;
  lastKnownPort: number | null;
  pairedAt: string;
  lastSeenAt: string | null;
  revoked: boolean;
}

export interface OutboundRemotePeerRecord {
  deviceId: string;
  deviceName: string;
  platform: string;
  ip: string;
  port: number;
  grantedRole: SessionRole;
  grantedCapabilities: SessionCapabilities;
  tokenHint: string | null;
  expectedProfileId: string | null;
  expectedRegion: string | null;
  pairedAt: string;
  lastConnectedAt: string | null;
}

export interface PairRequestOutcome {
  challengeId: string;
  verifyCode: string;
  expiresAt: string;
  status: string;
}

export interface PollRemotePairResultDto {
  approved: boolean;
  peer: OutboundRemotePeerRecord | null;
}

export interface RemotePeerHttpResponse {
  status: number;
  body: Record<string, unknown>;
  endpointIp: string;
  endpointPort: number;
  rediscoveredViaIpDrift: boolean;
}

export interface CreateSessionParams {
  label: string;
  role?: SessionRole;
  capabilities?: SessionCapabilities;
  ttl?: SessionTtl;
}

export type AuthorizationKind = 'session' | 'mcp' | 'peer';

export interface UpdateAuthorizationParams {
  kind: AuthorizationKind;
  id: string;
  label?: string;
  ttl?: SessionTtl;
}

export interface CreateMcpClientParams {
  label: string;
  role?: SessionRole;
  capabilities?: SessionCapabilities;
  allowedNamespaces?: string[];
  ttl?: SessionTtl;
  ttlHours?: number | null;
  expiresInHours?: number | null;
}

export interface ApprovePairChallengeParams {
  challengeId: string;
  verifyCode: string;
  grantedRole?: SessionRole;
  grantedCapabilities?: SessionCapabilities;
  peerIp?: string;
  peerPort?: number;
}

export interface PairRemotePeerParams {
  ip: string;
  port: number;
  requestedRole?: SessionRole;
}

export interface PollRemotePairParams {
  ip: string;
  port: number;
  challengeId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  requestedRole?: SessionRole;
  expectedProfileId?: string;
  expectedRegion?: string;
}

export interface RemoteProxyActionParams {
  deviceId: string;
  action: RemoteControlAction;
  payload?: Record<string, unknown>;
  expectedProfileId?: string;
  expectedRegion?: string;
}

export interface RemoteProxyValidatePatchParams {
  deviceId: string;
  patchPayload: Record<string, unknown>;
  expectedProfileId?: string;
  expectedRegion?: string;
}

export interface RemoteProxyStagePatchParams {
  deviceId: string;
  stagePayload: Record<string, unknown>;
  expectedProfileId?: string;
  expectedRegion?: string;
}

export interface RemoteProxySaveDraftParams {
  deviceId: string;
  draftPayload: Record<string, unknown>;
  expectedProfileId?: string;
  expectedRegion?: string;
}
