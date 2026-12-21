import type { BattleLibrary, FgaConfig } from '../battleLibrary';
import type { ChaldeaSettings } from '../chaldeaSettings';
import type { EditorPreferences } from '../editorPreferences';
import type { GlobalSettings } from '../globalSettings';
import type { MemoryEntry } from '../ai/accountMemory';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import type { ChatSessionRecord } from '../ai/chatSessionStore';
import type { LongTermPlanRecord } from '../ai/longTermPlanner';
import type { AiHostConfig, AiProviderConfig, AiRegion, ArtifactRecord } from '../ai/types';
import type { SchedulePolicy } from '../../types/interface';

// ============================================================================
// 1. Tauri IPC DTOs — exact 1:1 mirror of Rust src-tauri/src/webdav/commands.rs
//    (all structs serialized with #[serde(rename_all = "camelCase")])
// ============================================================================

export interface WebDavSyncScopes {
  battles: boolean;
  customSupportImages: boolean;
  globalSettings: boolean;
  accountProfile: boolean;
  aiChats: boolean;
  attachments: boolean;
  screenshots: boolean;
  personalReports: boolean;
  schedules: boolean;
  longTermPlans: boolean;
}

export const DEFAULT_WEBDAV_SYNC_SCOPES: WebDavSyncScopes = {
  battles: true,
  customSupportImages: true,
  globalSettings: true,
  // Personal account, chats, attachments must be explicitly opted in.
  accountProfile: false,
  aiChats: false,
  attachments: false,
  // Screenshots and PII-bearing reports are off by default, opt-in only.
  screenshots: false,
  personalReports: false,
  schedules: true,
  longTermPlans: true,
};

export interface WebDavProfileScope {
  profileId: string;
  region: AiRegion | string;
}

export interface WebDavConfigView {
  version: number;
  enabled: boolean;
  paused: boolean;
  baseUrl: string;
  username: string;
  remoteDir: string;
  spaceId: string | null;
  deviceId: string;
  deviceName: string;
  linkedProfileId: string | null;
  linkedRegion: AiRegion | string | null;
  linkedScopes?: WebDavProfileScope[];
  wifiOnlyAttachments: boolean;
  scopes: WebDavSyncScopes;
  supportsConditionalWrite: boolean | null;
  lastSyncedAt: string | null;
  lastRemoteEtag: string | null;
  hasPassword: boolean;
  passwordHint: string | null;
  hasPassphrase: boolean;
  passphraseHint: string | null;
  credentialBackend: string;
}

export interface SaveWebDavConfigInput {
  enabled?: boolean;
  paused?: boolean;
  baseUrl?: string;
  username?: string;
  remoteDir?: string;
  spaceId?: string | null;
  deviceName?: string;
  linkedProfileId?: string | null;
  linkedRegion?: string | null;
  linkedScopes?: WebDavProfileScope[];
  wifiOnlyAttachments?: boolean;
  scopes?: Partial<WebDavSyncScopes>;
  supportsConditionalWrite?: boolean | null;
  lastSyncedAt?: string | null;
  lastRemoteEtag?: string | null;
  /** Stored only in OS/host secret store; never returned back to frontend. */
  password?: string | null;
  clearPassword?: boolean;
  /** Client-side encryption unlock passphrase, stored separately from WebDAV password. */
  passphrase?: string | null;
  clearPassphrase?: boolean;
}

export interface WebDavTestConnectionInput {
  baseUrl?: string;
  username?: string;
  password?: string;
  remoteDir?: string;
}

export interface WebDavDiscoveredSpace {
  spaceId: string;
  manifestPresent: boolean;
  schemaVersion: number | null;
  updatedAt: string | null;
  devicesCount: number | null;
  commitId: string | null;
}

export interface WebDavConnectionTestResult {
  ok: boolean;
  supportsConditionalWrite: boolean;
  canRead: boolean;
  canWrite: boolean;
  canCleanup: boolean;
  degradedReason: string | null;
  spaces: WebDavDiscoveredSpace[];
  error: string | null;
}

export interface WebDavInitOrJoinSpaceInput {
  mode: 'create' | 'join';
  spaceId?: string | null;
  deviceName: string;
  linkedProfileId?: string | null;
  linkedRegion?: string | null;
  linkedScopes?: WebDavProfileScope[];
  passphrase?: string | null;
}

export interface WebDavManifestDevice {
  deviceId: string;
  deviceName: string;
  platform: string;
  linkedProfileId?: string | null;
  linkedRegion?: string | null;
  linkedScopes?: WebDavProfileScope[];
  lastSeenAt: string;
}

export interface WebDavManifestObjectEntry {
  objectId: string;
  category: SyncObjectCategory | string;
  revision: string;
  baseRevision?: string | null;
  sha256: string;
  encrypted: boolean;
  deleted: boolean;
  updatedAt: string;
  updatedByDeviceId: string;
  sizeBytes: number;
  blobRefs?: string[];
}

export interface WebDavManifestBlobEntry {
  blobId: string;
  sha256: string;
  plaintextSha256?: string | null;
  sizeBytes: number;
  mimeType: string;
  encrypted: boolean;
  required: boolean;
  category: string;
  updatedAt: string;
}

export interface WebDavRemoteManifest {
  schemaVersion: number;
  spaceId: string;
  commitId: string;
  parentCommitId?: string | null;
  updatedAt: string;
  updatedByDeviceId: string;
  encryptionEnabled: boolean;
  devices: Record<string, WebDavManifestDevice>;
  objects: Record<string, WebDavManifestObjectEntry>;
  blobs: Record<string, WebDavManifestBlobEntry>;
}

export interface WebDavInitOrJoinSpaceResult {
  spaceId: string;
  deviceId: string;
  deviceName: string;
  created: boolean;
  supportsConditionalWrite: boolean;
  remoteManifestExists: boolean;
  remoteManifest: WebDavRemoteManifest | null;
  remoteEtag: string | null;
}

export interface WebDavFetchManifestResult {
  exists: boolean;
  compatible: boolean;
  schemaVersion: number | null;
  supportedSchemaVersion: number;
  etag: string | null;
  strongEtag: boolean;
  manifest: WebDavRemoteManifest | null;
  error: string | null;
}

export interface WebDavPutObjectInput {
  objectId: string;
  revision: string;
  category: string;
  encrypted: boolean;
  deleted?: boolean;
  payload: unknown;
}

export interface WebDavPutBlobInput {
  blobId: string;
  dataBase64: string;
  mimeType: string;
  encrypted: boolean;
  required: boolean;
  category: string;
}

export interface WebDavPutObjectsAndCommitInput {
  spaceId?: string | null;
  expectedEtag?: string | null;
  manifest: WebDavRemoteManifest;
  objects: WebDavPutObjectInput[];
  blobs?: WebDavPutBlobInput[];
}

export interface WebDavPutObjectsAndCommitResult {
  committed: boolean;
  newEtag: string | null;
  conflict: boolean;
  conflictRemoteManifest: WebDavRemoteManifest | null;
  conflictRemoteEtag: string | null;
  uploadedObjects: string[];
  uploadedBlobs: string[];
  error: string | null;
}

export interface WebDavPullStagingBundleInput {
  spaceId?: string | null;
  objectIds?: string[];
  blobIds?: string[];
  skipAttachments?: boolean;
  wifiOnlyAttachments?: boolean;
  isMeteredNetwork?: boolean;
}

export interface WebDavPulledObject {
  objectId: string;
  revision: string;
  category: string;
  encrypted: boolean;
  deleted: boolean;
  sha256: string;
  payload: unknown;
}

export interface WebDavPulledBlob {
  blobId: string;
  mimeType: string;
  encrypted: boolean;
  required: boolean;
  category: string;
  sha256: string;
  sizeBytes: number;
  dataBase64: string;
}

export type WebDavPullErrorCode =
  | 'WEBDAV_UNSUPPORTED_SCHEMA_VERSION'
  | 'WEBDAV_UNLOCK_REQUIRED'
  | 'WEBDAV_DECRYPT_FAILED'
  | 'WEBDAV_INTEGRITY_ERROR'
  | 'WEBDAV_NETWORK_ERROR'
  | string;

export interface WebDavPullStagingBundleResult {
  ok: boolean;
  etag: string | null;
  manifest: WebDavRemoteManifest | null;
  objects: WebDavPulledObject[];
  blobs: WebDavPulledBlob[];
  deferredBlobs: string[];
  missingOptionalBlobs: string[];
  missingRequiredBlobs: string[];
  errorCode: WebDavPullErrorCode | null;
  error: string | null;
}

export interface WebDavRecoveryPointMeta {
  id: string;
  createdAt: string;
  reason: string;
  spaceId: string | null;
  deviceId: string;
  summary: string | null;
  sizeBytes: number;
  itemCount: number;
  sha256: string;
}

export interface WebDavCreateRecoveryPointInput {
  reason: string;
  summary?: string;
  itemCount?: number;
  payload: unknown;
}

export interface WebDavRestoreRecoveryPointResult {
  meta: WebDavRecoveryPointMeta;
  payload: unknown;
}

export interface WebDavUnbindInput {
  clearRemote: boolean;
  confirmSpaceId?: string | null;
}

export interface WebDavUnbindResult {
  unbound: boolean;
  remoteCleared: boolean;
  error: string | null;
}

export interface WebDavUploadBackupSnapshotInput {
  label?: string | null;
  encrypt: boolean;
  payload: unknown;
}

export interface WebDavUploadBackupSnapshotResult {
  snapshotId: string;
  remotePath: string;
  createdAt: string;
  sizeBytes: number;
  sha256: string;
  encrypted: boolean;
}

export interface WebDavBackupSnapshotMeta {
  snapshotId: string;
  remotePath: string;
  createdAt: string;
  label: string | null;
  sizeBytes: number;
  encrypted: boolean;
  schemaVersion: number;
}

export interface WebDavDownloadBackupSnapshotResult {
  snapshotId: string;
  createdAt: string;
  label: string | null;
  encrypted: boolean;
  sha256: string;
  payload: unknown;
}

// ============================================================================
// 2. Sync Domain Object Models & Merge / Conflict / Security Types
// ============================================================================

export type SyncObjectCategory =
  | 'battle'
  | 'global_settings'
  | 'account_snapshot'
  | 'account_memory'
  | 'ai_session'
  | 'ai_artifact'
  | 'schedule'
  | 'long_term_plan';

export interface CustomSupportImageRef {
  kind: 'servant' | 'ce' | 'friend';
  name: string;
  blobId: string;
  mimeType: 'image/png';
  sha256?: string;
}

export interface SyncedBattlePayload {
  schemaVersion: 1;
  entryId: string;
  data: FgaConfig;
  referencedSupportImages: CustomSupportImageRef[];
  updatedAt: string;
}

export interface SyncedAiProviderPortable {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  allowAccountSummary: boolean;
  supportsTools: boolean | null;
  supportsVision: boolean | null;
  contextWindowTokens?: number | null;
}

export interface SyncedAiSettingsPortable {
  enabled: boolean;
  providers: SyncedAiProviderPortable[];
  plannerModel: AiHostConfig['plannerModel'];
  executorModel: AiHostConfig['executorModel'];
  maxToolRounds: number;
  maxSimulationsPerRequest: number;
  autoCompactionEnabled?: boolean;
  defaultContextWindowTokens?: number;
  enableExternalMcp: boolean;
  customSystemPrompt?: string;
  searchOrder?: string[];
}

export interface SyncedMxuPortableSettings {
  theme?: 'light' | 'dark' | 'system';
  accentColor?: string;
  skinId?: string;
  skinReducedMotion?: boolean;
  language?: 'system' | 'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP' | 'ko-KR';
  backgroundOpacity?: number;
  confirmBeforeDelete?: boolean;
  maxLogsPerInstance?: number;
  autoClearLogsOnLaunch?: boolean;
  scheduledUpdateCheckEnabled?: boolean;
  scheduledUpdateCheckTime?: string;
  showOptionPreview?: boolean;
  screenshotFrameRate?: 'unlimited' | '5' | '1' | '0.2' | '0.033';
  hotkeys?: { startTasks: string; stopTasks: string; globalEnabled?: boolean };
  helpImproveSoftware?: boolean;
  customAccents?: Array<Record<string, unknown>>;
  globalOptionValues?: Record<string, unknown>;
  githubAcceleratorMirror?: string | null;
}

export interface SyncedGlobalSettingsPayload {
  schemaVersion: 1;
  mxu?: SyncedMxuPortableSettings;
  fga?: GlobalSettings;
  editorPreferences?: EditorPreferences;
  chaldea?: ChaldeaSettings;
  ai?: SyncedAiSettingsPortable;
  updatedAt: string;
}

export interface SyncedAccountSnapshotPayload {
  schemaVersion: 1;
  profileId: string;
  region: AiRegion;
  snapshot: ProfileAccountSnapshot;
  updatedAt: string;
}

export interface SyncedAccountMemoryPayload {
  schemaVersion: 1;
  profileId: string;
  region: AiRegion;
  entries: MemoryEntry[];
  updatedAt: string;
}

export interface SyncedChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  blobId?: string;
  textContent?: string;
  willSendToModel: boolean;
  uploadStatus: 'ready' | 'failed';
  isScreenshot?: boolean;
  pendingDownload?: boolean;
}

export interface SyncedChatSessionPayload {
  schemaVersion: 1;
  session: ChatSessionRecord;
  blobRefs: string[];
  updatedAt: string;
}

export interface SyncedArtifactPayload {
  schemaVersion: 1;
  artifact: ArtifactRecord;
  containsPii?: boolean;
  updatedAt: string;
}

export interface SyncedSchedulePayload {
  schemaVersion: 1;
  policy: SchedulePolicy;
  updatedAt: string;
}

export interface SyncedLongTermPlanPayload {
  schemaVersion: 1;
  plan: LongTermPlanRecord;
  updatedAt: string;
}

export interface PendingBaseUrlChange {
  providerId: string;
  providerName: string;
  previousBaseUrl: string;
  incomingBaseUrl: string;
  hasLocalApiKey: boolean;
  detectedAt: string;
}

export type SyncConflictKind =
  | 'battle_dual_version'
  | 'delete_vs_edit'
  | 'field_conflict'
  | 'base_url_change';

export type ConflictResolutionChoice = 'keep_local' | 'use_remote' | 'save_both';

export interface SyncConflictItem {
  conflictId: string;
  objectId: string;
  category: SyncObjectCategory;
  kind: SyncConflictKind;
  title: string;
  description: string;
  localSummary: string;
  remoteSummary: string;
  localPayload: unknown;
  remotePayload: unknown;
  basePayload?: unknown;
  remoteRevision?: string;
  remoteDeleted?: boolean;
  localDeleted?: boolean;
  defaultStrategy: ConflictResolutionChoice;
  chosenStrategy?: ConflictResolutionChoice;
}

export interface FirstSyncCategorySummary {
  category: SyncObjectCategory;
  localCount: number;
  remoteCount: number;
  incomingAdditions: number;
  outgoingAdditions: number;
  conflicts: number;
}

export interface FirstSyncPreview {
  spaceId: string;
  remoteEtag: string | null;
  isEmptyLocalDevice: boolean;
  localTotalItems: number;
  remoteTotalItems: number;
  incomingAdditions: number;
  outgoingAdditions: number;
  conflictCount: number;
  estimatedAttachmentBytes: number;
  categories: FirstSyncCategorySummary[];
  conflicts: SyncConflictItem[];
  warnings: string[];
}

export interface MissingAssetsSummary {
  /** Optional attachments deferred (e.g. Wi-Fi only) or missing remotely — show as "待下载". */
  pendingOptionalBlobIds: string[];
  /** Required battle support image blobs missing locally — blocks battle execution. */
  missingRequiredBattleBlobs: Array<{
    battleId: string;
    battleName: string;
    blobId: string;
    imageKind: 'servant' | 'ce' | 'friend';
    imageName: string;
  }>;
  blockedBattleIds: string[];
  repairEntry: string;
}

export interface LocalBaselineEntry {
  objectId: string;
  category: SyncObjectCategory;
  revision: string;
  sha256: string;
  deleted: boolean;
  payload: unknown;
  updatedAt: string;
}

export interface LocalSyncBaselineState {
  version: 1;
  spaceId: string | null;
  lastCommitId: string | null;
  lastRemoteEtag: string | null;
  entries: Record<string, LocalBaselineEntry>;
}

export interface LocalFullStateSnapshot {
  version: 1;
  capturedAt: string;
  battleLibrary?: BattleLibrary;
  globalSettings?: SyncedGlobalSettingsPayload;
  schedules?: SchedulePolicy[];
  accountSnapshots?: Record<string, ProfileAccountSnapshot>;
  accountMemories?: Record<string, MemoryEntry[]>;
  chatSessions?: Record<string, ChatSessionRecord>;
  artifacts?: Record<string, ArtifactRecord>;
  longTermPlans?: Record<string, LongTermPlanRecord>;
  aiHostConfig?: AiHostConfig;
}

export type SyncCoordinatorStateKind =
  | 'disabled'
  | 'idle'
  | 'syncing'
  | 'paused'
  | 'degraded_backup_only'
  | 'needs_first_sync_confirmation'
  | 'needs_conflict_resolution'
  | 'error';

export interface SyncCoordinatorSnapshot {
  state: SyncCoordinatorStateKind;
  config: WebDavConfigView;
  online: boolean;
  isMeteredNetwork: boolean;
  pendingDirtyCategories: SyncObjectCategory[];
  lastSyncedAt: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
  firstSyncPreview: FirstSyncPreview | null;
  activeConflicts: SyncConflictItem[];
  pendingBaseUrlChanges: PendingBaseUrlChange[];
  missingAssets: MissingAssetsSummary;
  recoveryPoints: WebDavRecoveryPointMeta[];
  backupSnapshots: WebDavBackupSnapshotMeta[];
  connectionTest: WebDavConnectionTestResult | null;
}

/** Provider record extended with local runtime baseUrl-confirmation guard. */
export interface GuardedAiProviderConfig extends AiProviderConfig {
  pendingBaseUrlConfirmation?: boolean;
  pendingIncomingBaseUrl?: string | null;
}

export const SUPPORTED_MANIFEST_SCHEMA_VERSION = 1;
