import i18n from 'i18next';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '../../utils/paths';
import { validateFga, type BattleEntry, type BattleLibrary } from '../battleLibrary';
import type { ChaldeaSettings } from '../chaldeaSettings';
import type { EditorPreferences } from '../editorPreferences';
import type { GlobalSettings } from '../globalSettings';
import type { MemoryEntry } from '../ai/accountMemory';
import type { ProfileAccountSnapshot } from '../ai/accountSnapshot';
import type { ChatSessionRecord } from '../ai/chatSessionStore';
import type { LongTermPlanRecord } from '../ai/longTermPlanner';
import type { AiHostConfig, AiRegion, ArtifactRecord, ProfileScope } from '../ai/types';
import type { OptionValue, SchedulePolicy } from '../../types/interface';
import {
  applySyncedAiSettingsWithBaseUrlGuard,
  assertSafeUntrustedInput,
  contentDigest,
  evaluateMissingBattleAssets,
  exportBattleEntryForSync,
  exportGlobalSettingsForSync,
  exportSchedulePolicyForSync,
  findForbiddenSyncKeys,
  isCategoryEnabled,
  isPlainObject,
  makeOpaqueObjectId,
  makeSupportBlobId,
  planThreeWaySync,
  sanitizeChatSessionForSync,
  setLocalScheduleDeviceId,
  shouldSyncArtifact,
  stableHashHex,
  validateRemoteGlobalSettingsPayload,
  type LocalSyncObject,
  type RemoteSyncObjectInput,
} from './syncAdapters';
import {
  SUPPORTED_MANIFEST_SCHEMA_VERSION,
  type ConflictResolutionChoice,
  type CustomSupportImageRef,
  type GuardedAiProviderConfig,
  type LocalFullStateSnapshot,
  type LocalSyncBaselineState,
  type MissingAssetsSummary,
  type PendingBaseUrlChange,
  type SaveWebDavConfigInput,
  type SyncConflictItem,
  type SyncCoordinatorSnapshot,
  type SyncCoordinatorStateKind,
  type SyncObjectCategory,
  type SyncedAccountMemoryPayload,
  type SyncedAccountSnapshotPayload,
  type SyncedArtifactPayload,
  type SyncedBattlePayload,
  type SyncedChatSessionPayload,
  type SyncedGlobalSettingsPayload,
  type SyncedLongTermPlanPayload,
  type SyncedSchedulePayload,
  type WebDavBackupSnapshotMeta,
  type WebDavConfigView,
  type WebDavConnectionTestResult,
  type WebDavInitOrJoinSpaceInput,
  type WebDavManifestBlobEntry,
  type WebDavManifestObjectEntry,
  type WebDavProfileScope,
  type WebDavPutBlobInput,
  type WebDavPutObjectInput,
  type WebDavRecoveryPointMeta,
  type WebDavRemoteManifest,
  type WebDavTestConnectionInput,
  type WebDavUnbindInput,
  type WebDavUnbindResult,
} from './types';
import {
  createDefaultWebDavConfigView,
  getWebDavHostBridge,
  normalizeWebDavLinkedScopes,
  type WebDavHostBridge,
} from './webdavBridge';

function tsync(key: string, fallback: string, options?: Record<string, unknown>): string {
  if (!i18n.isInitialized) return fallback;
  const res = i18n.t(key, { ns: 'fgaa', defaultValue: fallback, ...options });
  return typeof res === 'string' && res.length > 0 ? res : fallback;
}

function scopeKeyOf(scope: { profileId: string; region: string }): string {
  return `${scope.profileId}:${scope.region}`;
}

function scopeOfRecord(
  rec: { profileId?: string; region?: string },
  fallback: ProfileScope,
): ProfileScope {
  const profileId = rec.profileId?.trim() || fallback.profileId;
  const region = (rec.region?.trim().toUpperCase() || fallback.region) as AiRegion;
  return { profileId, region };
}

function parseScopeKey(key: string, fallback: ProfileScope): ProfileScope {
  const idx = key.lastIndexOf(':');
  if (idx <= 0 || idx >= key.length - 1) return fallback;
  const profileId = key.slice(0, idx).trim() || fallback.profileId;
  const region = (key.slice(idx + 1).trim().toUpperCase() || fallback.region) as AiRegion;
  return { profileId, region };
}

// ============================================================================
// Local State Provider Interface (decoupled for both live app & deterministic tests)
// ============================================================================

export interface CustomSupportImageData {
  kind: 'servant' | 'ce' | 'friend';
  name: string;
  base64Png: string;
  sha256?: string;
}

export interface LocalSyncStateProvider {
  getProfileScope(): ProfileScope;
  listAvailableProfileScopes?(): Promise<ProfileScope[]>;
  readBattleLibrary(): Promise<BattleLibrary>;
  writeBattleLibrary(library: BattleLibrary): Promise<void>;
  listCustomSupportImages(): Promise<CustomSupportImageData[]>;
  importCustomSupportImage(img: CustomSupportImageData): Promise<void>;
  readGlobalSettings(): Promise<{
    mxuRaw?: Record<string, unknown>;
    fga?: GlobalSettings;
    editorPreferences?: EditorPreferences;
    chaldea?: ChaldeaSettings;
    ai?: AiHostConfig;
  }>;
  applyGlobalSettings(
    payload: SyncedGlobalSettingsPayload,
    guardedAiConfig?: AiHostConfig & { providers: GuardedAiProviderConfig[] },
  ): Promise<void>;
  readSchedules(): Promise<SchedulePolicy[]>;
  writeSchedules(policies: SchedulePolicy[]): Promise<void>;
  readAccountSnapshot(scope: ProfileScope): Promise<ProfileAccountSnapshot | null>;
  writeAccountSnapshot(scope: ProfileScope, snapshot: ProfileAccountSnapshot): Promise<void>;
  readAccountMemories(scope: ProfileScope): Promise<MemoryEntry[]>;
  writeAccountMemories(scope: ProfileScope, entries: MemoryEntry[]): Promise<void>;
  readChatSessions(scope: ProfileScope): Promise<ChatSessionRecord[]>;
  writeChatSessions(scope: ProfileScope, sessions: ChatSessionRecord[]): Promise<void>;
  readArtifacts(scope: ProfileScope): Promise<ArtifactRecord[]>;
  writeArtifacts(scope: ProfileScope, artifacts: ArtifactRecord[]): Promise<void>;
  readLongTermPlans(scope: ProfileScope): Promise<LongTermPlanRecord[]>;
  writeLongTermPlans(scope: ProfileScope, plans: LongTermPlanRecord[]): Promise<void>;
  loadBaseline(spaceId: string): Promise<LocalSyncBaselineState | null>;
  saveBaseline(spaceId: string, baseline: LocalSyncBaselineState): Promise<void>;
  clearBaseline(spaceId: string): Promise<void>;
}

const BASELINE_LS_PREFIX = 'fgaa.webdav.baseline.v1:';

function safeReadBaselineLs(spaceId: string): LocalSyncBaselineState | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(`${BASELINE_LS_PREFIX}${spaceId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalSyncBaselineState;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

function safeWriteBaselineLs(spaceId: string, baseline: LocalSyncBaselineState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(`${BASELINE_LS_PREFIX}${spaceId}`, JSON.stringify(baseline));
  } catch {
    // Ignore restricted storage errors.
  }
}

function safeClearBaselineLs(spaceId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(`${BASELINE_LS_PREFIX}${spaceId}`);
  } catch {
    // Ignore restricted storage errors.
  }
}

export function createEmptyBaseline(spaceId: string | null = null): LocalSyncBaselineState {
  return {
    version: 1,
    spaceId,
    lastCommitId: null,
    lastRemoteEtag: null,
    entries: {},
  };
}

// ============================================================================
// Sync Dirty Bus (stores call notifySyncDirty without circular dependency)
// ============================================================================

type DirtyListener = (category: SyncObjectCategory) => void;
const dirtyListeners = new Set<DirtyListener>();

export function notifySyncDirty(category: SyncObjectCategory): void {
  for (const listener of dirtyListeners) {
    try {
      listener(category);
    } catch {
      // Never block store saves on sync listener errors.
    }
  }
}

export function subscribeSyncDirty(listener: DirtyListener): () => void {
  dirtyListeners.add(listener);
  return () => {
    dirtyListeners.delete(listener);
  };
}

// ============================================================================
// WebDavSyncCoordinator
// ============================================================================

export interface SyncCoordinatorOptions {
  bridge?: WebDavHostBridge;
  stateProvider: LocalSyncStateProvider;
  debounceMs?: number;
  maxCasRetries?: number;
  platform?: string;
  /** Syncs WebDAV config.deviceId into global schedule deviceId (default true; disable in multi-device same-process tests). */
  syncLocalScheduleDeviceId?: boolean;
}

export class WebDavSyncCoordinator {
  private bridge: WebDavHostBridge;
  private readonly stateProvider: LocalSyncStateProvider;
  private readonly debounceMs: number;
  private readonly maxCasRetries: number;
  private readonly platform: string;
  private readonly syncLocalScheduleDeviceId: boolean;

  private config: WebDavConfigView = createDefaultWebDavConfigView();
  private state: SyncCoordinatorStateKind = 'disabled';
  private online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  private isMeteredNetwork = false;
  private pendingDirty = new Set<SyncObjectCategory>();
  private lastSyncedAt: string | null = null;
  private lastError: string | null = null;
  private lastErrorCode: string | null = null;
  private firstSyncPreview: SyncCoordinatorSnapshot['firstSyncPreview'] = null;
  private activeConflicts: SyncConflictItem[] = [];
  private pendingBaseUrlChanges: PendingBaseUrlChange[] = [];
  private missingAssets: MissingAssetsSummary = {
    pendingOptionalBlobIds: [],
    missingRequiredBattleBlobs: [],
    blockedBattleIds: [],
    repairEntry: 'fgaa-sync',
  };
  private recoveryPoints: WebDavRecoveryPointMeta[] = [];
  private backupSnapshots: WebDavBackupSnapshotMeta[] = [];
  private connectionTest: WebDavConnectionTestResult | null = null;

  private pendingFirstSyncContext: {
    remoteManifest: WebDavRemoteManifest | null;
    remoteEtag: string | null;
    remoteObjects: Record<string, RemoteSyncObjectInput>;
    pulledBlobs: Map<string, { dataBase64: string; mimeType: string; sha256: string }>;
  } | null = null;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private syncInFlight = false;
  private applyingRemote = false;
  private started = false;
  private unsubDirty: (() => void) | null = null;
  private listeners = new Set<() => void>();
  private cachedSnapshot: SyncCoordinatorSnapshot | null = null;

  constructor(options: SyncCoordinatorOptions) {
    this.bridge = options.bridge ?? getWebDavHostBridge();
    this.stateProvider = options.stateProvider;
    this.debounceMs = options.debounceMs ?? 2500;
    this.maxCasRetries = options.maxCasRetries ?? 3;
    this.syncLocalScheduleDeviceId = options.syncLocalScheduleDeviceId ?? true;
    this.platform =
      options.platform ??
      (typeof window !== 'undefined' && '__FGAA_ANDROID__' in window ? 'android' : 'windows');
  }

  private alignScheduleDeviceId(): void {
    if (this.syncLocalScheduleDeviceId && this.config.deviceId) {
      setLocalScheduleDeviceId(this.config.deviceId);
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SyncCoordinatorSnapshot => {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = {
        state: this.state,
        config: structuredClone(this.config),
        online: this.online,
        isMeteredNetwork: this.isMeteredNetwork,
        pendingDirtyCategories: [...this.pendingDirty],
        lastSyncedAt: this.lastSyncedAt,
        lastError: this.lastError,
        lastErrorCode: this.lastErrorCode,
        firstSyncPreview: this.firstSyncPreview ? structuredClone(this.firstSyncPreview) : null,
        activeConflicts: structuredClone(this.activeConflicts),
        pendingBaseUrlChanges: structuredClone(this.pendingBaseUrlChanges),
        missingAssets: structuredClone(this.missingAssets),
        recoveryPoints: structuredClone(this.recoveryPoints),
        backupSnapshots: structuredClone(this.backupSnapshots),
        connectionTest: this.connectionTest ? structuredClone(this.connectionTest) : null,
      };
    }
    return this.cachedSnapshot;
  };

  private emit(): void {
    this.cachedSnapshot = null;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore UI subscriber error
      }
    }
  }

  private recomputeIdleState(): SyncCoordinatorStateKind {
    if (!this.config.enabled) return 'disabled';
    if (this.config.paused) return 'paused';
    if (this.config.supportsConditionalWrite === false) return 'degraded_backup_only';
    if (this.firstSyncPreview) return 'needs_first_sync_confirmation';
    if (this.activeConflicts.length > 0) return 'needs_conflict_resolution';
    return 'idle';
  }

  async initialize(): Promise<WebDavConfigView> {
    const loaded = await this.bridge.getConfig();
    if (loaded && typeof loaded === 'object') {
      this.config = loaded;
    }
    this.alignScheduleDeviceId();
    this.lastSyncedAt = this.config.lastSyncedAt;
    this.state = this.recomputeIdleState();
    try {
      const points = await this.bridge.listRecoveryPoints();
      this.recoveryPoints = Array.isArray(points) ? points : [];
    } catch {
      this.recoveryPoints = [];
    }
    this.emit();
    return structuredClone(this.config);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubDirty = subscribeSyncDirty((category) => {
      this.notifyLocalChange(category);
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline);
      window.addEventListener('offline', this.handleOffline);
    }
    void this.initialize().then(() => {
      if (this.config.enabled && !this.config.paused && this.config.spaceId && this.online) {
        if (this.config.supportsConditionalWrite !== false) {
          void this.syncNow('startup');
        }
      }
    });
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.unsubDirty?.();
    this.unsubDirty = null;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline);
      window.removeEventListener('offline', this.handleOffline);
    }
  }

  private handleVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      if (
        this.config.enabled &&
        !this.config.paused &&
        this.config.spaceId &&
        this.config.supportsConditionalWrite !== false &&
        this.online
      ) {
        void this.syncNow('foreground');
      }
    }
  };

  private handleOnline = (): void => {
    this.setOnline(true);
  };

  private handleOffline = (): void => {
    this.setOnline(false);
  };

  setOnline(online: boolean): void {
    const wasOffline = !this.online;
    this.online = online;
    this.emit();
    if (
      online &&
      wasOffline &&
      this.config.enabled &&
      !this.config.paused &&
      this.config.spaceId &&
      this.config.supportsConditionalWrite !== false &&
      this.pendingDirty.size > 0
    ) {
      void this.syncNow('reconnect_flush');
    }
  }

  setMeteredNetwork(metered: boolean): void {
    this.isMeteredNetwork = metered;
    this.emit();
  }

  /**
   * Records a local change to a syncable category (NEVER called for long-task progress).
   * Batches rapid edits with debounce; queues when offline for automatic reconnect flush.
   */
  notifyLocalChange(category: SyncObjectCategory): void {
    // Ignore loopback dirty notifications emitted while applying remote state or restoring snapshots.
    if (this.applyingRemote) return;
    if (!this.config.enabled) return;
    if (!isCategoryEnabled(category, this.config.scopes)) return;
    this.pendingDirty.add(category);
    this.emit();

    if (this.config.paused || this.config.supportsConditionalWrite === false || !this.online) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.online && this.config.enabled && !this.config.paused && this.config.spaceId) {
        void this.syncNow('local_change');
      }
    }, this.debounceMs);
  }

  async saveConfig(input: SaveWebDavConfigInput): Promise<WebDavConfigView> {
    // Always merge partial scope patches with current scopes so Rust's WebDavSyncScopeConfig
    // deserialization never resets untouched flags back to #[serde(default)].
    const normalizedInput: SaveWebDavConfigInput = input.scopes
      ? { ...input, scopes: { ...this.config.scopes, ...input.scopes } }
      : input;
    this.config = await this.bridge.saveConfig(normalizedInput);
    this.alignScheduleDeviceId();
    this.lastSyncedAt = this.config.lastSyncedAt;
    this.state = this.recomputeIdleState();
    this.emit();
    return structuredClone(this.config);
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.saveConfig({ paused });
    if (!paused && this.pendingDirty.size > 0 && this.online && this.config.spaceId) {
      await this.syncNow('resume');
    }
  }

  async testConnection(
    input?: WebDavTestConnectionInput | null,
  ): Promise<WebDavConnectionTestResult> {
    const result = await this.bridge.testConnection(input);
    this.connectionTest = result;
    if (result.ok) {
      this.config = await this.bridge.saveConfig({
        supportsConditionalWrite: result.supportsConditionalWrite,
      });
      this.state = this.recomputeIdleState();
    }
    this.emit();
    return structuredClone(result);
  }

  async initOrJoinSpace(input: WebDavInitOrJoinSpaceInput): Promise<{
    spaceId: string;
    needsFirstSyncPreview: boolean;
  }> {
    const res = await this.bridge.initOrJoinSpace(input);
    this.config = await this.bridge.getConfig();
    this.alignScheduleDeviceId();
    this.state = this.recomputeIdleState();
    this.emit();

    if (res.supportsConditionalWrite && res.remoteManifestExists && res.remoteManifest) {
      await this.prepareFirstSyncPreview();
      return { spaceId: res.spaceId, needsFirstSyncPreview: true };
    }
    return { spaceId: res.spaceId, needsFirstSyncPreview: false };
  }

  // ==========================================================================
  // Local Export / Snapshot / Apply Helpers
  // ==========================================================================

  private async collectLocalExport(): Promise<{
    localObjects: Record<string, LocalSyncObject>;
    localSupportBlobs: Map<string, CustomSupportImageData>;
    localSupportKeys: Set<string>;
    localAiHostConfig?: AiHostConfig;
    fullSnapshot: LocalFullStateSnapshot;
  }> {
    const scopes = this.config.scopes;
    const profileScopes = this.resolveProfileScopes();
    const nowIso = new Date().toISOString();
    const localObjects: Record<string, LocalSyncObject> = {};
    const localSupportBlobs = new Map<string, CustomSupportImageData>();
    const localSupportKeys = new Set<string>();

    const [
      battleLibrary,
      customImages,
      globalSettingsBundle,
      schedules,
      perScopeBundles,
    ] = await Promise.all([
      this.stateProvider.readBattleLibrary(),
      this.stateProvider.listCustomSupportImages(),
      this.stateProvider.readGlobalSettings(),
      this.stateProvider.readSchedules(),
      Promise.all(
        profileScopes.map(async (profileScope) => {
          const [accountSnap, accountMemories, chatSessions, artifacts, plans] = await Promise.all([
            this.stateProvider.readAccountSnapshot(profileScope),
            this.stateProvider.readAccountMemories(profileScope),
            this.stateProvider.readChatSessions(profileScope),
            this.stateProvider.readArtifacts(profileScope),
            this.stateProvider.readLongTermPlans(profileScope),
          ]);
          return { profileScope, accountSnap, accountMemories, chatSessions, artifacts, plans };
        }),
      ),
    ]);

    for (const img of customImages) {
      const bId = makeSupportBlobId(img.kind, img.name);
      localSupportBlobs.set(bId, img);
      localSupportKeys.add(`${img.kind}:${img.name}`);
    }

    // 1. Battles
    if (scopes.battles) {
      for (const entry of battleLibrary.entries) {
        const exported = exportBattleEntryForSync(entry, {
          customSupportImages: scopes.customSupportImages ? customImages : [],
          updatedAt: nowIso,
        });
        localObjects[exported.objectId] = {
          objectId: exported.objectId,
          category: 'battle',
          payload: exported.payload,
          blobRefs: exported.blobRefs,
          updatedAt: exported.payload.updatedAt,
        };
      }
    }

    // 2. Global Settings
    const exportedGlobals = exportGlobalSettingsForSync({
      mxuRaw: globalSettingsBundle.mxuRaw,
      fga: globalSettingsBundle.fga,
      editorPreferences: globalSettingsBundle.editorPreferences,
      chaldea: globalSettingsBundle.chaldea,
      ai: globalSettingsBundle.ai,
      updatedAt: nowIso,
    });
    if (scopes.globalSettings) {
      const hasAnySetting =
        exportedGlobals.mxu !== undefined ||
        exportedGlobals.fga !== undefined ||
        exportedGlobals.editorPreferences !== undefined ||
        exportedGlobals.chaldea !== undefined ||
        exportedGlobals.ai !== undefined;
      if (hasAnySetting) {
        const objId = makeOpaqueObjectId('global_settings', 'singleton');
        localObjects[objId] = {
          objectId: objId,
          category: 'global_settings',
          payload: exportedGlobals,
          updatedAt: exportedGlobals.updatedAt,
        };
      }
    }

    // Aggregate per-scope state across all linked (profileId, region) scopes without clobbering
    const snapshotAccountSnapshots: Record<string, ProfileAccountSnapshot> = {};
    const snapshotAccountMemories: Record<string, MemoryEntry[]> = {};
    const allChatSessions = new Map<string, ChatSessionRecord>();
    const allArtifacts = new Map<string, ArtifactRecord>();
    const allPlans = new Map<string, LongTermPlanRecord>();

    for (const bundle of perScopeBundles) {
      const { profileScope, accountSnap, accountMemories, chatSessions, artifacts, plans } = bundle;
      const scopeKey = scopeKeyOf(profileScope);

      if (accountSnap) {
        snapshotAccountSnapshots[scopeKey] = structuredClone(accountSnap);
      }
      snapshotAccountMemories[scopeKey] = structuredClone(accountMemories);

      // 3. Account Profile (Snapshot + Memory) per scope
      if (scopes.accountProfile) {
        if (
          accountSnap &&
          (Object.keys(accountSnap.inventory).length > 0 ||
            Object.keys(accountSnap.servants).length > 0 ||
            Object.keys(accountSnap.craftEssences).length > 0 ||
            Object.keys(accountSnap.classBoards).length > 0 ||
            Object.keys(accountSnap.grandClassBoards).length > 0)
        ) {
          const objId = makeOpaqueObjectId('account_snapshot', scopeKey);
          const payload: SyncedAccountSnapshotPayload = {
            schemaVersion: 1,
            profileId: profileScope.profileId,
            region: profileScope.region,
            snapshot: structuredClone(accountSnap),
            updatedAt: accountSnap.updatedAt,
          };
          localObjects[objId] = {
            objectId: objId,
            category: 'account_snapshot',
            payload,
            updatedAt: payload.updatedAt,
          };
        }

        if (accountMemories.length > 0) {
          const objId = makeOpaqueObjectId('account_memory', scopeKey);
          const payload: SyncedAccountMemoryPayload = {
            schemaVersion: 1,
            profileId: profileScope.profileId,
            region: profileScope.region,
            entries: structuredClone(accountMemories),
            updatedAt: accountMemories.reduce(
              (latest, e) => (e.updatedAt > latest ? e.updatedAt : latest),
              nowIso,
            ),
          };
          localObjects[objId] = {
            objectId: objId,
            category: 'account_memory',
            payload,
            updatedAt: payload.updatedAt,
          };
        }
      }

      for (const session of chatSessions) {
        if (!allChatSessions.has(session.sessionId)) {
          allChatSessions.set(session.sessionId, structuredClone(session));
        }
      }
      for (const artifact of artifacts) {
        if (!allArtifacts.has(artifact.refId)) {
          allArtifacts.set(artifact.refId, structuredClone(artifact));
        }
      }
      for (const plan of plans) {
        if (!allPlans.has(plan.planId)) {
          allPlans.set(plan.planId, structuredClone(plan));
        }
      }
    }

    // 4. AI Chats (strictly stripped of LongTaskCenter jobId/progressCard/streaming turns)
    if (scopes.aiChats) {
      for (const session of allChatSessions.values()) {
        const { payload, blobRefs } = sanitizeChatSessionForSync(session, {
          attachments: scopes.attachments,
          screenshots: scopes.screenshots,
        });
        const objId = makeOpaqueObjectId('ai_session', session.sessionId);
        localObjects[objId] = {
          objectId: objId,
          category: 'ai_session',
          payload,
          blobRefs,
          updatedAt: payload.updatedAt,
        };
      }
    }

    // 5. AI Artifacts (explicitly saved reports/drafts, respecting PII/attachments flags)
    if (scopes.attachments || scopes.personalReports) {
      for (const artifact of allArtifacts.values()) {
        if (!shouldSyncArtifact(artifact, scopes)) continue;
        const objId = makeOpaqueObjectId('ai_artifact', artifact.refId);
        const payload: SyncedArtifactPayload = {
          schemaVersion: 1,
          artifact: structuredClone(artifact),
          updatedAt: artifact.updatedAt,
        };
        localObjects[objId] = {
          objectId: objId,
          category: 'ai_artifact',
          payload,
          updatedAt: payload.updatedAt,
        };
      }
    }

    // 6. Schedules
    if (scopes.schedules) {
      for (const policy of schedules) {
        const payload = exportSchedulePolicyForSync(policy);
        const objId = makeOpaqueObjectId('schedule', policy.id);
        localObjects[objId] = {
          objectId: objId,
          category: 'schedule',
          payload,
          updatedAt: payload.updatedAt,
        };
      }
    }

    // 7. Long-Term Plans
    if (scopes.longTermPlans) {
      for (const plan of allPlans.values()) {
        const objId = makeOpaqueObjectId('long_term_plan', plan.planId);
        const payload: SyncedLongTermPlanPayload = {
          schemaVersion: 1,
          plan: structuredClone(plan),
          updatedAt: plan.updatedAt,
        };
        localObjects[objId] = {
          objectId: objId,
          category: 'long_term_plan',
          payload,
          updatedAt: payload.updatedAt,
        };
      }
    }

    // Defensive check: verify NO long-task keys or raw secrets leaked into any syncable object
    for (const [objId, obj] of Object.entries(localObjects)) {
      const forbidden = findForbiddenSyncKeys(obj.payload);
      if (forbidden.length > 0) {
        throw new Error(`SYNC_ISOLATION_VIOLATION (${objId}): ${forbidden.join(', ')}`);
      }
    }

    const fullSnapshot: LocalFullStateSnapshot = {
      version: 1,
      capturedAt: nowIso,
      battleLibrary: structuredClone(battleLibrary),
      globalSettings: exportedGlobals,
      schedules: structuredClone(schedules),
      accountSnapshots: snapshotAccountSnapshots,
      accountMemories: snapshotAccountMemories,
      chatSessions: Object.fromEntries(allChatSessions.entries()),
      artifacts: Object.fromEntries(allArtifacts.entries()),
      longTermPlans: Object.fromEntries(allPlans.entries()),
      aiHostConfig: globalSettingsBundle.ai ? structuredClone(globalSettingsBundle.ai) : undefined,
    };

    return {
      localObjects,
      localSupportBlobs,
      localSupportKeys,
      localAiHostConfig: globalSettingsBundle.ai,
      fullSnapshot,
    };
  }

  resolveProfileScopes(): ProfileScope[] {
    const fromProvider = this.stateProvider.getProfileScope();
    const fallbackProfileId = this.config.linkedProfileId?.trim() || fromProvider.profileId || 'default';
    const fallbackRegion = (this.config.linkedRegion?.trim() || fromProvider.region || 'CN').toUpperCase();
    const normalized = normalizeWebDavLinkedScopes(
      this.config.linkedScopes,
      fallbackProfileId,
      fallbackRegion,
    );
    return normalized.map((s) => ({
      profileId: s.profileId,
      region: s.region as AiRegion,
    }));
  }

  private resolveProfileScope(): ProfileScope {
    return this.resolveProfileScopes()[0];
  }

  async listAvailableLocalScopes(): Promise<WebDavProfileScope[]> {
    const primary = this.resolveProfileScope();
    const detected = await this.stateProvider.listAvailableProfileScopes?.();
    if (!detected || detected.length === 0) {
      return [primary];
    }
    return normalizeWebDavLinkedScopes(detected, primary.profileId, primary.region);
  }

  // ==========================================================================
  // First-Sync Preview & Conflict Confirmation
  // ==========================================================================

  async prepareFirstSyncPreview(): Promise<SyncCoordinatorSnapshot['firstSyncPreview']> {
    const spaceId = this.config.spaceId;
    if (!spaceId) throw new Error('WEBDAV_NO_SPACE_CONFIGURED');

    this.state = 'syncing';
    this.lastError = null;
    this.lastErrorCode = null;
    this.emit();

    try {
      const manifestRes = await this.bridge.fetchRemoteManifest(spaceId);
      if (!manifestRes.compatible && manifestRes.exists) {
        this.state = 'error';
        this.lastErrorCode = 'WEBDAV_UNSUPPORTED_SCHEMA_VERSION';
        this.lastError =
          manifestRes.error ??
          tsync(
            'sync.errors.unsupportedSchema',
            `Remote schema version v${manifestRes.schemaVersion} is newer than supported v${manifestRes.supportedSchemaVersion}`,
            {
              remote: manifestRes.schemaVersion ?? '?',
              supported: manifestRes.supportedSchemaVersion,
            },
          );
        this.emit();
        return null;
      }

      const pulledObjects: Record<string, RemoteSyncObjectInput> = {};
      const pulledBlobs = new Map<string, { dataBase64: string; mimeType: string; sha256: string }>();

      if (manifestRes.exists && manifestRes.manifest) {
        const bundle = await this.bridge.pullStagingBundle({
          spaceId,
          wifiOnlyAttachments: this.config.wifiOnlyAttachments,
          isMeteredNetwork: this.isMeteredNetwork,
        });
        if (!bundle.ok) {
          this.state = 'error';
          this.lastErrorCode = bundle.errorCode ?? 'WEBDAV_PULL_FAILED';
          this.lastError =
            bundle.error ?? tsync('sync.errors.pullFailed', 'Failed to pull remote data');
          this.emit();
          return null;
        }
        for (const obj of bundle.objects) {
          const meta = manifestRes.manifest.objects[obj.objectId];
          pulledObjects[obj.objectId] = {
            objectId: obj.objectId,
            category: obj.category as SyncObjectCategory,
            revision: obj.revision,
            baseRevision: meta?.baseRevision ?? null,
            deleted: obj.deleted,
            payload: obj.payload,
            updatedAt: meta?.updatedAt ?? new Date().toISOString(),
          };
        }
        for (const blob of bundle.blobs) {
          pulledBlobs.set(blob.blobId, {
            dataBase64: blob.dataBase64,
            mimeType: blob.mimeType,
            sha256: blob.sha256,
          });
        }
      }

      const { localObjects, localAiHostConfig } = await this.collectLocalExport();
      const baseline =
        (await this.stateProvider.loadBaseline(spaceId)) ?? createEmptyBaseline(spaceId);

      const plan = planThreeWaySync({
        spaceId,
        localDeviceId: this.config.deviceId,
        scopes: this.config.scopes,
        baseline,
        localObjects,
        remoteManifest: manifestRes.manifest,
        remoteObjects: pulledObjects,
        localAiHostConfig,
        isFirstSync: true,
      });

      plan.preview.remoteEtag = manifestRes.etag;
      this.firstSyncPreview = plan.preview;
      this.activeConflicts = plan.conflicts;
      this.pendingFirstSyncContext = {
        remoteManifest: manifestRes.manifest,
        remoteEtag: manifestRes.etag,
        remoteObjects: pulledObjects,
        pulledBlobs,
      };
      this.state = 'needs_first_sync_confirmation';
      this.emit();
      return structuredClone(plan.preview);
    } catch (error) {
      this.state = 'error';
      this.lastError = error instanceof Error ? error.message : String(error);
      this.emit();
      return null;
    }
  }

  cancelFirstSyncPreview(): void {
    this.firstSyncPreview = null;
    this.activeConflicts = [];
    this.pendingFirstSyncContext = null;
    this.state = this.recomputeIdleState();
    this.emit();
  }

  async confirmFirstSync(
    resolutions: Record<string, ConflictResolutionChoice> = {},
  ): Promise<{ ok: boolean; error?: string }> {
    const spaceId = this.config.spaceId;
    if (!spaceId) return { ok: false, error: 'NO_SPACE' };
    this.firstSyncPreview = null;
    return this.executeSyncCycle({
      reason: 'first_sync_confirmed',
      resolutions,
      forceRecoveryPoint: true,
      preloaded: this.pendingFirstSyncContext ?? undefined,
    });
  }

  async resolveConflicts(
    resolutions: Record<string, ConflictResolutionChoice>,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.executeSyncCycle({
      reason: 'conflict_resolved',
      resolutions,
      forceRecoveryPoint: true,
    });
  }

  // ==========================================================================
  // Main Bidirectional Sync Cycle with CAS Retry & Atomic Staging
  // ==========================================================================

  async syncNow(
    reason = 'manual',
    resolutions: Record<string, ConflictResolutionChoice> = {},
  ): Promise<{ ok: boolean; error?: string; errorCode?: string }> {
    if (!this.config.enabled) {
      return { ok: false, error: 'SYNC_DISABLED' };
    }
    if (this.config.paused) {
      return { ok: false, error: 'SYNC_PAUSED' };
    }
    if (!this.config.spaceId) {
      return { ok: false, error: 'NO_SPACE_CONFIGURED' };
    }
    if (this.config.supportsConditionalWrite === false) {
      this.state = 'degraded_backup_only';
      this.emit();
      return { ok: false, error: 'CONDITIONAL_WRITE_UNSUPPORTED' };
    }
    if (!this.online) {
      return { ok: false, error: 'OFFLINE_QUEUED' };
    }
    if (this.syncInFlight) {
      return { ok: false, error: 'SYNC_IN_FLIGHT' };
    }

    // If this device has never synced with this space and remote already has data, require first-sync preview!
    const existingBaseline = await this.stateProvider.loadBaseline(this.config.spaceId);
    const hasBaseline = Boolean(existingBaseline && Object.keys(existingBaseline.entries).length > 0);
    if (!hasBaseline && Object.keys(resolutions).length === 0 && reason !== 'first_sync_confirmed') {
      const remoteCheck = await this.bridge.fetchRemoteManifest(this.config.spaceId);
      if (!remoteCheck.compatible && remoteCheck.exists) {
        this.state = 'error';
        this.lastErrorCode = 'WEBDAV_UNSUPPORTED_SCHEMA_VERSION';
        this.lastError =
          remoteCheck.error ??
          `Unsupported remote schema version v${remoteCheck.schemaVersion}`;
        this.emit();
        return { ok: false, error: this.lastError, errorCode: this.lastErrorCode };
      }
      if (
        remoteCheck.exists &&
        remoteCheck.manifest &&
        Object.keys(remoteCheck.manifest.objects).length > 0
      ) {
        await this.prepareFirstSyncPreview();
        return { ok: true };
      }
    }

    return this.executeSyncCycle({
      reason,
      resolutions,
      forceRecoveryPoint: !hasBaseline,
    });
  }

  private async executeSyncCycle(params: {
    reason: string;
    resolutions: Record<string, ConflictResolutionChoice>;
    forceRecoveryPoint: boolean;
    preloaded?: {
      remoteManifest: WebDavRemoteManifest | null;
      remoteEtag: string | null;
      remoteObjects: Record<string, RemoteSyncObjectInput>;
      pulledBlobs: Map<string, { dataBase64: string; mimeType: string; sha256: string }>;
    };
  }): Promise<{ ok: boolean; error?: string; errorCode?: string }> {
    const spaceId = this.config.spaceId;
    if (!spaceId) return { ok: false, error: 'NO_SPACE' };

    this.syncInFlight = true;
    this.state = 'syncing';
    this.lastError = null;
    this.lastErrorCode = null;
    this.emit();

    try {
      let attempt = 0;
      let currentRemoteManifest: WebDavRemoteManifest | null = params.preloaded?.remoteManifest ?? null;
      let currentRemoteEtag: string | null = params.preloaded?.remoteEtag ?? null;
      let preloadedObjects = params.preloaded?.remoteObjects ?? null;
      let preloadedBlobs = params.preloaded?.pulledBlobs ?? null;
      let recoveryPointCreated = false;

      while (attempt < this.maxCasRetries) {
        attempt += 1;

        let remoteObjects: Record<string, RemoteSyncObjectInput> = {};
        const pulledBlobs = new Map<string, { dataBase64: string; mimeType: string; sha256: string }>();
        let deferredOptionalBlobs: string[] = [];
        let missingRequiredBlobs: string[] = [];

        if (attempt === 1 && preloadedObjects && preloadedBlobs) {
          remoteObjects = preloadedObjects;
          for (const [k, v] of preloadedBlobs.entries()) pulledBlobs.set(k, v);
          preloadedObjects = null;
          preloadedBlobs = null;
        } else {
          if (!currentRemoteManifest) {
            const manifestRes = await this.bridge.fetchRemoteManifest(spaceId);
            if (manifestRes.exists && !manifestRes.compatible) {
              this.state = 'error';
              this.lastErrorCode = 'WEBDAV_UNSUPPORTED_SCHEMA_VERSION';
              this.lastError =
                manifestRes.error ??
                `Unsupported remote schema v${manifestRes.schemaVersion} (supported: v${manifestRes.supportedSchemaVersion})`;
              this.emit();
              return { ok: false, error: this.lastError, errorCode: this.lastErrorCode };
            }
            if (manifestRes.error && !manifestRes.exists) {
              throw new Error(manifestRes.error);
            }
            currentRemoteManifest = manifestRes.manifest;
            currentRemoteEtag = manifestRes.etag;
          }

          if (currentRemoteManifest) {
            const bundle = await this.bridge.pullStagingBundle({
              spaceId,
              wifiOnlyAttachments: this.config.wifiOnlyAttachments,
              isMeteredNetwork: this.isMeteredNetwork,
              skipAttachments: !this.config.scopes.attachments && !this.config.scopes.customSupportImages,
            });
            if (!bundle.ok) {
              this.state = 'error';
              this.lastErrorCode = bundle.errorCode ?? 'WEBDAV_PULL_FAILED';
              this.lastError = bundle.error ?? 'Failed to pull remote staging bundle';
              this.emit();
              return { ok: false, error: this.lastError, errorCode: this.lastErrorCode };
            }
            if (bundle.etag) currentRemoteEtag = bundle.etag;
            if (bundle.manifest) currentRemoteManifest = bundle.manifest;
            deferredOptionalBlobs = [...bundle.deferredBlobs, ...bundle.missingOptionalBlobs];
            missingRequiredBlobs = [...bundle.missingRequiredBlobs];
            for (const obj of bundle.objects) {
              const meta = currentRemoteManifest?.objects[obj.objectId];
              remoteObjects[obj.objectId] = {
                objectId: obj.objectId,
                category: obj.category as SyncObjectCategory,
                revision: obj.revision,
                baseRevision: meta?.baseRevision ?? null,
                deleted: obj.deleted,
                payload: obj.payload,
                updatedAt: meta?.updatedAt ?? new Date().toISOString(),
              };
            }
            for (const blob of bundle.blobs) {
              pulledBlobs.set(blob.blobId, {
                dataBase64: blob.dataBase64,
                mimeType: blob.mimeType,
                sha256: blob.sha256,
              });
            }
          }
        }

        const baseline =
          (await this.stateProvider.loadBaseline(spaceId)) ?? createEmptyBaseline(spaceId);
        const { localObjects, localSupportBlobs, localSupportKeys, localAiHostConfig, fullSnapshot } =
          await this.collectLocalExport();

        const plan = planThreeWaySync({
          spaceId,
          localDeviceId: this.config.deviceId,
          scopes: this.config.scopes,
          baseline,
          localObjects,
          remoteManifest: currentRemoteManifest,
          remoteObjects,
          localAiHostConfig,
          resolutions: params.resolutions,
          isFirstSync: Object.keys(baseline.entries).length === 0,
        });

        // If unresolved conflicts remain, pause and ask the player — NEVER silently overwrite!
        if (plan.conflicts.length > 0) {
          this.activeConflicts = plan.conflicts;
          this.pendingBaseUrlChanges = plan.pendingBaseUrlChanges;
          this.state = 'needs_conflict_resolution';
          this.emit();
          return { ok: true };
        }

        // Auto-create a local recovery point BEFORE applying any remote changes or first sync!
        const hasIncomingChanges =
          plan.applyLocally.length > 0 ||
          plan.deleteLocally.length > 0 ||
          plan.extraBattleCopies.length > 0;
        if ((params.forceRecoveryPoint || hasIncomingChanges) && !recoveryPointCreated) {
          const rp = await this.bridge.createRecoveryPoint({
            reason: params.reason,
            summary: `Before sync (${params.reason}): apply=${plan.applyLocally.length}, del=${plan.deleteLocally.length}`,
            itemCount: Object.keys(localObjects).length,
            payload: fullSnapshot,
          });
          this.recoveryPoints = [rp, ...this.recoveryPoints.filter((p) => p.id !== rp.id)];
          recoveryPointCreated = true;
        }

        // Build and commit remote upload FIRST (or if nothing to upload, apply locally directly).
        let finalEtag = currentRemoteEtag;
        let finalCommitId = currentRemoteManifest?.commitId ?? null;

        if (plan.uploadToRemote.length > 0 || !currentRemoteManifest) {
          const nowIso = new Date().toISOString();
          const commitId = `commit_${Date.now().toString(36)}_${stableHashHex(`${this.config.deviceId}:${attempt}:${nowIso}`).slice(0, 8)}`;
          const nextManifestObjects: Record<string, WebDavManifestObjectEntry> = {
            ...(currentRemoteManifest?.objects ?? {}),
          };
          const nextManifestBlobs: Record<string, WebDavManifestBlobEntry> = {
            ...(currentRemoteManifest?.blobs ?? {}),
          };

          const putObjects: WebDavPutObjectInput[] = [];
          const putBlobs: WebDavPutBlobInput[] = [];
          const uploadedBlobIds = new Set<string>();

          for (const item of plan.uploadToRemote) {
            const payloadJson = JSON.stringify(item.payload);
            const digest = contentDigest(item.payload);
            putObjects.push({
              objectId: item.objectId,
              revision: item.revision,
              category: item.category,
              encrypted: item.encrypted,
              deleted: item.deleted,
              payload: item.payload,
            });
            nextManifestObjects[item.objectId] = {
              objectId: item.objectId,
              category: item.category,
              revision: item.revision,
              baseRevision: item.baseRevision,
              sha256: digest,
              encrypted: item.encrypted,
              deleted: item.deleted,
              updatedAt: nowIso,
              updatedByDeviceId: this.config.deviceId,
              sizeBytes: payloadJson.length,
              ...(item.blobRefs && item.blobRefs.length > 0 ? { blobRefs: item.blobRefs } : {}),
            };

            // Attach referenced custom support image blobs if not already on remote
            if (item.category === 'battle' && this.config.scopes.customSupportImages && item.blobRefs) {
              for (const blobId of item.blobRefs) {
                if (uploadedBlobIds.has(blobId) || nextManifestBlobs[blobId]) continue;
                const localBlob = localSupportBlobs.get(blobId);
                if (!localBlob) continue;
                uploadedBlobIds.add(blobId);
                const sha = localBlob.sha256 ?? stableHashHex(localBlob.base64Png);
                putBlobs.push({
                  blobId,
                  dataBase64: localBlob.base64Png,
                  mimeType: 'image/png',
                  encrypted: false,
                  required: true,
                  category: 'custom_support_image',
                });
                nextManifestBlobs[blobId] = {
                  blobId,
                  sha256: sha,
                  plaintextSha256: sha,
                  sizeBytes: Math.ceil((localBlob.base64Png.length * 3) / 4),
                  mimeType: 'image/png',
                  encrypted: false,
                  required: true,
                  category: 'custom_support_image',
                  updatedAt: nowIso,
                };
              }
            }
          }

          const nextManifest: WebDavRemoteManifest = {
            schemaVersion: SUPPORTED_MANIFEST_SCHEMA_VERSION,
            spaceId,
            commitId,
            parentCommitId: currentRemoteManifest?.commitId ?? null,
            updatedAt: nowIso,
            updatedByDeviceId: this.config.deviceId,
            encryptionEnabled: this.config.hasPassphrase,
            devices: {
              ...(currentRemoteManifest?.devices ?? {}),
              [this.config.deviceId]: {
                deviceId: this.config.deviceId,
                deviceName: this.config.deviceName,
                platform: this.platform,
                linkedProfileId: this.config.linkedProfileId,
                linkedRegion: this.config.linkedRegion,
                linkedScopes: this.resolveProfileScopes(),
                lastSeenAt: nowIso,
              },
            },
            objects: nextManifestObjects,
            blobs: nextManifestBlobs,
          };

          const commitRes = await this.bridge.putObjectsAndCommit({
            spaceId,
            expectedEtag: currentRemoteEtag,
            manifest: nextManifest,
            objects: putObjects,
            blobs: putBlobs.length > 0 ? putBlobs : undefined,
          });

          if (commitRes.conflict) {
            // CAS 412 race: re-read conflict remote manifest and re-merge!
            currentRemoteManifest = commitRes.conflictRemoteManifest;
            currentRemoteEtag = commitRes.conflictRemoteEtag;
            continue;
          }
          if (!commitRes.committed) {
            throw new Error(commitRes.error ?? 'WEBDAV_COMMIT_FAILED');
          }
          finalEtag = commitRes.newEtag;
          finalCommitId = commitId;
        }

        // Apply staged remote updates into local stores ONLY after validation & commit succeed!
        // Suppress loopback dirty notifications triggered by store setters during remote apply.
        this.applyingRemote = true;
        try {
          await this.applyPlanToLocalStores({
            plan,
            pulledBlobs,
            localSupportKeys,
            deferredOptionalBlobs,
            missingRequiredBlobs,
          });
        } finally {
          this.applyingRemote = false;
        }

        // Persist updated baseline
        const nextBaseline: LocalSyncBaselineState = {
          version: 1,
          spaceId,
          lastCommitId: finalCommitId,
          lastRemoteEtag: finalEtag,
          entries: plan.nextBaselineEntries,
        };
        await this.stateProvider.saveBaseline(spaceId, nextBaseline);

        const syncedAt = new Date().toISOString();
        this.config = await this.bridge.saveConfig({
          lastSyncedAt: syncedAt,
          lastRemoteEtag: finalEtag,
        });
        this.lastSyncedAt = syncedAt;
        this.pendingDirty.clear();
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
          this.debounceTimer = null;
        }
        this.activeConflicts = [];
        this.pendingFirstSyncContext = null;
        this.pendingBaseUrlChanges = plan.pendingBaseUrlChanges;
        this.state = this.recomputeIdleState();
        this.emit();
        return { ok: true };
      }

      throw new Error('WEBDAV_CAS_RETRY_EXHAUSTED');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.state = 'error';
      this.lastError = msg;
      if (!this.lastErrorCode) {
        this.lastErrorCode = msg.includes('WEBDAV_') ? msg.split(':')[0] : 'WEBDAV_SYNC_ERROR';
      }
      this.emit();
      return { ok: false, error: msg, errorCode: this.lastErrorCode ?? undefined };
    } finally {
      this.syncInFlight = false;
    }
  }

  private async applyPlanToLocalStores(params: {
    plan: ReturnType<typeof planThreeWaySync>;
    pulledBlobs: Map<string, { dataBase64: string; mimeType: string; sha256: string }>;
    localSupportKeys: Set<string>;
    deferredOptionalBlobs: string[];
    missingRequiredBlobs: string[];
  }): Promise<void> {
    const { plan, pulledBlobs, localSupportKeys } = params;
    const profileScopes = this.resolveProfileScopes();
    const primaryScope = profileScopes[0];

    // 1. Apply Battles & import referenced custom support images
    const battleApplies = plan.applyLocally.filter((a) => a.category === 'battle');
    const battleDeletes = new Set(
      plan.deleteLocally.filter((d) => d.category === 'battle').map((d) => d.objectId),
    );
    const customRefsByEntryId: Record<string, CustomSupportImageRef[]> = {};

    if (
      battleApplies.length > 0 ||
      battleDeletes.size > 0 ||
      plan.extraBattleCopies.length > 0
    ) {
      const currentLib = await this.stateProvider.readBattleLibrary();
      const entryMap = new Map<string, BattleEntry>(
        currentLib.entries.map((e) => [e.id, structuredClone(e)]),
      );

      for (const entry of currentLib.entries) {
        const objId = makeOpaqueObjectId('battle', entry.id);
        if (battleDeletes.has(objId)) {
          entryMap.delete(entry.id);
        }
      }

      for (const item of battleApplies) {
        const payload = item.payload as SyncedBattlePayload;
        entryMap.set(payload.entryId, {
          id: payload.entryId,
          data: structuredClone(payload.data),
        });
        customRefsByEntryId[payload.entryId] = payload.referencedSupportImages;
        // Import any downloaded custom support image blobs
        for (const imgRef of payload.referencedSupportImages) {
          const downloaded = pulledBlobs.get(imgRef.blobId);
          if (downloaded) {
            await this.stateProvider.importCustomSupportImage({
              kind: imgRef.kind,
              name: imgRef.name,
              base64Png: downloaded.dataBase64,
              sha256: downloaded.sha256,
            });
            localSupportKeys.add(`${imgRef.kind}:${imgRef.name}`);
          }
        }
      }

      for (const copy of plan.extraBattleCopies) {
        entryMap.set(copy.id, structuredClone(copy));
      }

      const nextLibrary: BattleLibrary = { version: 1, entries: [...entryMap.values()] };
      await this.stateProvider.writeBattleLibrary(nextLibrary);

      const missingReport = evaluateMissingBattleAssets({
        library: nextLibrary,
        customRefsByEntryId,
        localAvailableKeys: localSupportKeys,
        missingBlobIds: new Set(params.missingRequiredBlobs),
      });
      missingReport.pendingOptionalBlobIds = [...new Set(params.deferredOptionalBlobs)];
      this.missingAssets = missingReport;
    } else {
      this.missingAssets = {
        ...this.missingAssets,
        pendingOptionalBlobIds: [...new Set(params.deferredOptionalBlobs)],
      };
    }

    // 2. Apply Global Settings (preserving local keys & enforcing baseUrl confirmation guard)
    const globalsApply = plan.applyLocally.find((a) => a.category === 'global_settings');
    if (globalsApply) {
      await this.stateProvider.applyGlobalSettings(
        globalsApply.payload as SyncedGlobalSettingsPayload,
        plan.guardedAiConfig,
      );
    }

    // 3. Apply Account Snapshot & Memory across ALL synced scopes
    const snapApplies = plan.applyLocally.filter((a) => a.category === 'account_snapshot');
    for (const snapApply of snapApplies) {
      const p = snapApply.payload as SyncedAccountSnapshotPayload;
      await this.stateProvider.writeAccountSnapshot(
        { profileId: p.profileId, region: p.region },
        p.snapshot,
      );
    }
    const memApplies = plan.applyLocally.filter((a) => a.category === 'account_memory');
    for (const memApply of memApplies) {
      const p = memApply.payload as SyncedAccountMemoryPayload;
      await this.stateProvider.writeAccountMemories(
        { profileId: p.profileId, region: p.region },
        p.entries,
      );
    }

    // 4. Apply AI Chat Sessions per (profileId, region) scope (preserving branches, zero model requests!)
    const sessionApplies = plan.applyLocally.filter((a) => a.category === 'ai_session');
    const sessionDeletes = new Set(
      plan.deleteLocally.filter((d) => d.category === 'ai_session').map((d) => d.objectId),
    );
    if (sessionApplies.length > 0 || sessionDeletes.size > 0) {
      const appliesByScope = new Map<string, { scope: ProfileScope; items: ChatSessionRecord[] }>();
      for (const item of sessionApplies) {
        const p = item.payload as SyncedChatSessionPayload;
        const targetScope = scopeOfRecord(p.session, primaryScope);
        const key = scopeKeyOf(targetScope);
        const bucket = appliesByScope.get(key) ?? { scope: targetScope, items: [] };
        bucket.items.push(p.session);
        appliesByScope.set(key, bucket);
      }
      const scopesToVisit = new Map<string, ProfileScope>();
      for (const [key, entry] of appliesByScope.entries()) {
        scopesToVisit.set(key, entry.scope);
      }
      if (sessionDeletes.size > 0) {
        for (const s of profileScopes) {
          scopesToVisit.set(scopeKeyOf(s), s);
        }
      }
      for (const [key, targetScope] of scopesToVisit.entries()) {
        const current = await this.stateProvider.readChatSessions(targetScope);
        const map = new Map(current.map((s) => [s.sessionId, s]));
        let mutated = false;
        for (const s of current) {
          if (sessionDeletes.has(makeOpaqueObjectId('ai_session', s.sessionId))) {
            map.delete(s.sessionId);
            mutated = true;
          }
        }
        const incoming = appliesByScope.get(key)?.items ?? [];
        for (const s of incoming) {
          map.set(s.sessionId, s);
          mutated = true;
        }
        if (mutated) {
          await this.stateProvider.writeChatSessions(targetScope, [...map.values()]);
        }
      }
    }

    // 5. Apply AI Artifacts per (profileId, region) scope
    const artApplies = plan.applyLocally.filter((a) => a.category === 'ai_artifact');
    const artDeletes = new Set(
      plan.deleteLocally.filter((d) => d.category === 'ai_artifact').map((d) => d.objectId),
    );
    if (artApplies.length > 0 || artDeletes.size > 0) {
      const appliesByScope = new Map<string, { scope: ProfileScope; items: ArtifactRecord[] }>();
      for (const item of artApplies) {
        const p = item.payload as SyncedArtifactPayload;
        const targetScope = scopeOfRecord(p.artifact, primaryScope);
        const key = scopeKeyOf(targetScope);
        const bucket = appliesByScope.get(key) ?? { scope: targetScope, items: [] };
        bucket.items.push(p.artifact);
        appliesByScope.set(key, bucket);
      }
      const scopesToVisit = new Map<string, ProfileScope>();
      for (const [key, entry] of appliesByScope.entries()) {
        scopesToVisit.set(key, entry.scope);
      }
      if (artDeletes.size > 0) {
        for (const s of profileScopes) {
          scopesToVisit.set(scopeKeyOf(s), s);
        }
      }
      for (const [key, targetScope] of scopesToVisit.entries()) {
        const current = await this.stateProvider.readArtifacts(targetScope);
        const map = new Map(current.map((a) => [a.refId, a]));
        let mutated = false;
        for (const a of current) {
          if (artDeletes.has(makeOpaqueObjectId('ai_artifact', a.refId))) {
            map.delete(a.refId);
            mutated = true;
          }
        }
        const incoming = appliesByScope.get(key)?.items ?? [];
        for (const a of incoming) {
          map.set(a.refId, a);
          mutated = true;
        }
        if (mutated) {
          await this.stateProvider.writeArtifacts(targetScope, [...map.values()]);
        }
      }
    }

    // 6. Apply Schedules
    const schedApplies = plan.applyLocally.filter((a) => a.category === 'schedule');
    const schedDeletes = new Set(
      plan.deleteLocally.filter((d) => d.category === 'schedule').map((d) => d.objectId),
    );
    if (schedApplies.length > 0 || schedDeletes.size > 0) {
      const current = await this.stateProvider.readSchedules();
      const map = new Map(current.map((p) => [p.id, p]));
      for (const p of current) {
        if (schedDeletes.has(makeOpaqueObjectId('schedule', p.id))) {
          map.delete(p.id);
        }
      }
      for (const item of schedApplies) {
        const p = item.payload as SyncedSchedulePayload;
        map.set(p.policy.id, p.policy);
      }
      await this.stateProvider.writeSchedules([...map.values()]);
    }

    // 7. Apply Long-Term Plans per (profileId, region) scope
    const planApplies = plan.applyLocally.filter((a) => a.category === 'long_term_plan');
    const planDeletes = new Set(
      plan.deleteLocally.filter((d) => d.category === 'long_term_plan').map((d) => d.objectId),
    );
    if (planApplies.length > 0 || planDeletes.size > 0) {
      const appliesByScope = new Map<string, { scope: ProfileScope; items: LongTermPlanRecord[] }>();
      for (const item of planApplies) {
        const p = item.payload as SyncedLongTermPlanPayload;
        const targetScope = scopeOfRecord(p.plan, primaryScope);
        const key = scopeKeyOf(targetScope);
        const bucket = appliesByScope.get(key) ?? { scope: targetScope, items: [] };
        bucket.items.push(p.plan);
        appliesByScope.set(key, bucket);
      }
      const scopesToVisit = new Map<string, ProfileScope>();
      for (const [key, entry] of appliesByScope.entries()) {
        scopesToVisit.set(key, entry.scope);
      }
      if (planDeletes.size > 0) {
        for (const s of profileScopes) {
          scopesToVisit.set(scopeKeyOf(s), s);
        }
      }
      for (const [key, targetScope] of scopesToVisit.entries()) {
        const current = await this.stateProvider.readLongTermPlans(targetScope);
        const map = new Map(current.map((p) => [p.planId, p]));
        let mutated = false;
        for (const p of current) {
          if (planDeletes.has(makeOpaqueObjectId('long_term_plan', p.planId))) {
            map.delete(p.planId);
            mutated = true;
          }
        }
        const incoming = appliesByScope.get(key)?.items ?? [];
        for (const p of incoming) {
          map.set(p.planId, p);
          mutated = true;
        }
        if (mutated) {
          await this.stateProvider.writeLongTermPlans(targetScope, [...map.values()]);
        }
      }
    }
  }

  // ==========================================================================
  // Security Confirmation: Remote AI Base URL Change
  // ==========================================================================

  async confirmBaseUrlChange(providerId: string, accept: boolean): Promise<boolean> {
    const pending = this.pendingBaseUrlChanges.find((c) => c.providerId === providerId);
    if (!pending) return false;

    const currentSettings = await this.stateProvider.readGlobalSettings();
    if (currentSettings.ai) {
      const updatedProviders: GuardedAiProviderConfig[] = currentSettings.ai.providers.map((p) => {
        if (p.id !== providerId) return p;
        return {
          ...p,
          baseUrl: accept ? pending.incomingBaseUrl : pending.previousBaseUrl,
          pendingBaseUrlConfirmation: false,
          pendingIncomingBaseUrl: null,
        };
      });
      const updatedHostConfig: AiHostConfig & { providers: GuardedAiProviderConfig[] } = {
        ...currentSettings.ai,
        providers: updatedProviders,
      };
      const exported = exportGlobalSettingsForSync({
        mxuRaw: currentSettings.mxuRaw,
        fga: currentSettings.fga,
        editorPreferences: currentSettings.editorPreferences,
        chaldea: currentSettings.chaldea,
        ai: updatedHostConfig,
      });
      await this.stateProvider.applyGlobalSettings(exported, updatedHostConfig);
    }

    this.pendingBaseUrlChanges = this.pendingBaseUrlChanges.filter(
      (c) => c.providerId !== providerId,
    );
    this.emit();
    return true;
  }

  // ==========================================================================
  // Recovery Points & Degraded One-Way Backup / Manual Import
  // ==========================================================================

  async refreshRecoveryPoints(): Promise<WebDavRecoveryPointMeta[]> {
    this.recoveryPoints = await this.bridge.listRecoveryPoints();
    this.emit();
    return structuredClone(this.recoveryPoints);
  }

  async restoreRecoveryPoint(pointId: string): Promise<boolean> {
    const res = await this.bridge.restoreRecoveryPoint(pointId);
    const snapshot = res.payload as LocalFullStateSnapshot;
    if (!snapshot || snapshot.version !== 1) {
      throw new Error('INVALID_RECOVERY_POINT_SNAPSHOT');
    }
    this.applyingRemote = true;
    try {
      await this.applyLocalRecoverySnapshot(snapshot);
    } finally {
      this.applyingRemote = false;
    }
    this.emit();
    return true;
  }

  /**
   * Builds a strictly sanitized portable snapshot for remote one-way WebDAV backup:
   * - Runs every chat session through `sanitizeChatSessionForSync` (strips jobId/progressCard/runId/streaming).
   * - Respects enabled scope flags & PII/screenshot opt-in switches.
   * - Strips local `aiHostConfig` (never uploads API keys/hints or local device bindings).
   * - Asserts zero forbidden long-task or secret keys before upload.
   */
  private async buildSanitizedRemoteBackupSnapshot(): Promise<LocalFullStateSnapshot> {
    const scopes = this.config.scopes;
    const nowIso = new Date().toISOString();
    const { fullSnapshot } = await this.collectLocalExport();

    const sanitizedSessions: Record<string, ChatSessionRecord> = {};
    if (scopes.aiChats && fullSnapshot.chatSessions) {
      for (const session of Object.values(fullSnapshot.chatSessions)) {
        const { payload } = sanitizeChatSessionForSync(session, {
          attachments: scopes.attachments,
          screenshots: scopes.screenshots,
        });
        sanitizedSessions[session.sessionId] = payload.session;
      }
    }

    const sanitizedArtifacts: Record<string, ArtifactRecord> = {};
    if ((scopes.attachments || scopes.personalReports) && fullSnapshot.artifacts) {
      for (const art of Object.values(fullSnapshot.artifacts)) {
        if (shouldSyncArtifact(art, scopes)) {
          sanitizedArtifacts[art.refId] = structuredClone(art);
        }
      }
    }

    const sanitizedBattles: BattleLibrary | undefined = scopes.battles && fullSnapshot.battleLibrary
      ? {
          version: 1,
          entries: fullSnapshot.battleLibrary.entries.map((e) => ({
            id: e.id,
            data: validateFga(e.data),
          })),
        }
      : undefined;

    const sanitizedSchedules: SchedulePolicy[] | undefined =
      scopes.schedules && fullSnapshot.schedules
        ? fullSnapshot.schedules.map((p) => exportSchedulePolicyForSync(p).policy)
        : undefined;

    const sanitizedRemote: LocalFullStateSnapshot = {
      version: 1,
      capturedAt: nowIso,
      ...(sanitizedBattles ? { battleLibrary: sanitizedBattles } : {}),
      ...(scopes.globalSettings && fullSnapshot.globalSettings
        ? { globalSettings: structuredClone(fullSnapshot.globalSettings) }
        : {}),
      ...(sanitizedSchedules ? { schedules: sanitizedSchedules } : {}),
      ...(scopes.accountProfile &&
      fullSnapshot.accountSnapshots &&
      Object.keys(fullSnapshot.accountSnapshots).length > 0
        ? { accountSnapshots: structuredClone(fullSnapshot.accountSnapshots) }
        : {}),
      ...(scopes.accountProfile &&
      fullSnapshot.accountMemories &&
      Object.keys(fullSnapshot.accountMemories).length > 0
        ? { accountMemories: structuredClone(fullSnapshot.accountMemories) }
        : {}),
      ...(scopes.aiChats ? { chatSessions: sanitizedSessions } : {}),
      ...(scopes.attachments || scopes.personalReports ? { artifacts: sanitizedArtifacts } : {}),
      ...(scopes.longTermPlans && fullSnapshot.longTermPlans
        ? { longTermPlans: structuredClone(fullSnapshot.longTermPlans) }
        : {}),
      // STRICTLY OMITTED: aiHostConfig (local hasApiKey/apiKeyHint/secrets stay local-only)
    };

    const forbidden = findForbiddenSyncKeys(sanitizedRemote);
    if (forbidden.length > 0) {
      throw new Error(`REMOTE_BACKUP_ISOLATION_VIOLATION: ${forbidden.join(', ')}`);
    }
    return sanitizedRemote;
  }

  async uploadManualBackup(label?: string): Promise<{ remotePath: string; snapshotId: string }> {
    const sanitizedRemote = await this.buildSanitizedRemoteBackupSnapshot();
    const res = await this.bridge.uploadBackupSnapshot({
      label: label ?? `backup-${new Date().toISOString().slice(0, 16)}`,
      encrypt: this.config.hasPassphrase,
      payload: sanitizedRemote,
    });
    await this.refreshBackupSnapshots();
    return { remotePath: res.remotePath, snapshotId: res.snapshotId };
  }

  async refreshBackupSnapshots(): Promise<WebDavBackupSnapshotMeta[]> {
    try {
      this.backupSnapshots = await this.bridge.listBackupSnapshots();
    } catch {
      this.backupSnapshots = [];
    }
    this.emit();
    return structuredClone(this.backupSnapshots);
  }

  async importManualBackup(snapshotId: string): Promise<boolean> {
    const { fullSnapshot: before, localAiHostConfig } = await this.collectLocalExport();
    await this.bridge.createRecoveryPoint({
      reason: 'before_manual_backup_import',
      summary: `Before importing backup ${snapshotId}`,
      payload: before,
    });
    const downloaded = await this.bridge.downloadBackupSnapshot(snapshotId);
    // Validate untrusted remote backup input before applying anything locally!
    assertSafeUntrustedInput(downloaded.payload);
    if (!isPlainObject(downloaded.payload) || downloaded.payload.version !== 1) {
      throw new Error('INVALID_BACKUP_SNAPSHOT');
    }
    const rawSnapshot = downloaded.payload as unknown as LocalFullStateSnapshot;
    const profileScope = this.resolveProfileScope();

    this.applyingRemote = true;
    try {
      if (rawSnapshot.battleLibrary && Array.isArray(rawSnapshot.battleLibrary.entries)) {
        const validatedLib: BattleLibrary = {
          version: 1,
          entries: rawSnapshot.battleLibrary.entries.map((e) => ({
            id: String(e.id),
            data: validateFga(e.data),
          })),
        };
        await this.stateProvider.writeBattleLibrary(validatedLib);
      }

      if (rawSnapshot.globalSettings) {
        const validatedGlobals = validateRemoteGlobalSettingsPayload(rawSnapshot.globalSettings);
        let guardedAi: (AiHostConfig & { providers: GuardedAiProviderConfig[] }) | undefined;
        if (validatedGlobals.ai && localAiHostConfig) {
          const guardRes = applySyncedAiSettingsWithBaseUrlGuard({
            localHostConfig: localAiHostConfig,
            remotePortable: validatedGlobals.ai,
          });
          guardedAi = guardRes.nextHostConfig;
          if (guardRes.pendingBaseUrlChanges.length > 0) {
            this.pendingBaseUrlChanges = [
              ...this.pendingBaseUrlChanges.filter(
                (existing) =>
                  !guardRes.pendingBaseUrlChanges.some((c) => c.providerId === existing.providerId),
              ),
              ...guardRes.pendingBaseUrlChanges,
            ];
          }
        }
        await this.stateProvider.applyGlobalSettings(validatedGlobals, guardedAi);
      }

      if (Array.isArray(rawSnapshot.schedules)) {
        const cleanSchedules = rawSnapshot.schedules.map((p) => exportSchedulePolicyForSync(p).policy);
        await this.stateProvider.writeSchedules(cleanSchedules);
      }

      if (rawSnapshot.accountSnapshots && isPlainObject(rawSnapshot.accountSnapshots)) {
        for (const [key, snap] of Object.entries(rawSnapshot.accountSnapshots)) {
          if (!snap) continue;
          const targetScope = parseScopeKey(key, profileScope);
          await this.stateProvider.writeAccountSnapshot(targetScope, snap);
        }
      }
      if (rawSnapshot.accountMemories && isPlainObject(rawSnapshot.accountMemories)) {
        for (const [key, entries] of Object.entries(rawSnapshot.accountMemories)) {
          if (!Array.isArray(entries)) continue;
          const targetScope = parseScopeKey(key, profileScope);
          await this.stateProvider.writeAccountMemories(targetScope, entries);
        }
      }
      if (rawSnapshot.chatSessions && isPlainObject(rawSnapshot.chatSessions)) {
        const byScope = new Map<string, { scope: ProfileScope; items: ChatSessionRecord[] }>();
        for (const raw of Object.values(rawSnapshot.chatSessions)) {
          const clean = sanitizeChatSessionForSync(raw, {
            attachments: true,
            screenshots: true,
          }).payload.session;
          const targetScope = scopeOfRecord(clean, profileScope);
          const key = scopeKeyOf(targetScope);
          const bucket = byScope.get(key) ?? { scope: targetScope, items: [] };
          bucket.items.push(clean);
          byScope.set(key, bucket);
        }
        for (const { scope, items } of byScope.values()) {
          await this.stateProvider.writeChatSessions(scope, items);
        }
      }
      if (rawSnapshot.artifacts && isPlainObject(rawSnapshot.artifacts)) {
        const byScope = new Map<string, { scope: ProfileScope; items: ArtifactRecord[] }>();
        for (const art of Object.values(rawSnapshot.artifacts)) {
          const targetScope = scopeOfRecord(art, profileScope);
          const key = scopeKeyOf(targetScope);
          const bucket = byScope.get(key) ?? { scope: targetScope, items: [] };
          bucket.items.push(art);
          byScope.set(key, bucket);
        }
        for (const { scope, items } of byScope.values()) {
          await this.stateProvider.writeArtifacts(scope, items);
        }
      }
      if (rawSnapshot.longTermPlans && isPlainObject(rawSnapshot.longTermPlans)) {
        const byScope = new Map<string, { scope: ProfileScope; items: LongTermPlanRecord[] }>();
        for (const plan of Object.values(rawSnapshot.longTermPlans)) {
          const targetScope = scopeOfRecord(plan, profileScope);
          const key = scopeKeyOf(targetScope);
          const bucket = byScope.get(key) ?? { scope: targetScope, items: [] };
          bucket.items.push(plan);
          byScope.set(key, bucket);
        }
        for (const { scope, items } of byScope.values()) {
          await this.stateProvider.writeLongTermPlans(scope, items);
        }
      }
    } finally {
      this.applyingRemote = false;
    }

    await this.refreshRecoveryPoints();
    this.emit();
    return true;
  }

  private async applyLocalRecoverySnapshot(snapshot: LocalFullStateSnapshot): Promise<void> {
    const profileScope = this.resolveProfileScope();
    if (snapshot.battleLibrary) {
      await this.stateProvider.writeBattleLibrary(snapshot.battleLibrary);
    }
    if (snapshot.globalSettings) {
      await this.stateProvider.applyGlobalSettings(snapshot.globalSettings, snapshot.aiHostConfig);
    }
    if (snapshot.schedules) {
      await this.stateProvider.writeSchedules(snapshot.schedules);
    }
    if (snapshot.accountSnapshots) {
      for (const [key, snap] of Object.entries(snapshot.accountSnapshots)) {
        if (!snap) continue;
        const targetScope = parseScopeKey(key, profileScope);
        await this.stateProvider.writeAccountSnapshot(targetScope, snap);
      }
    }
    if (snapshot.accountMemories) {
      for (const [key, entries] of Object.entries(snapshot.accountMemories)) {
        if (!Array.isArray(entries)) continue;
        const targetScope = parseScopeKey(key, profileScope);
        await this.stateProvider.writeAccountMemories(targetScope, entries);
      }
    }
    if (snapshot.chatSessions) {
      const byScope = new Map<string, { scope: ProfileScope; items: ChatSessionRecord[] }>();
      for (const session of Object.values(snapshot.chatSessions)) {
        const targetScope = scopeOfRecord(session, profileScope);
        const key = scopeKeyOf(targetScope);
        const bucket = byScope.get(key) ?? { scope: targetScope, items: [] };
        bucket.items.push(session);
        byScope.set(key, bucket);
      }
      for (const { scope, items } of byScope.values()) {
        await this.stateProvider.writeChatSessions(scope, items);
      }
    }
    if (snapshot.artifacts) {
      const byScope = new Map<string, { scope: ProfileScope; items: ArtifactRecord[] }>();
      for (const art of Object.values(snapshot.artifacts)) {
        const targetScope = scopeOfRecord(art, profileScope);
        const key = scopeKeyOf(targetScope);
        const bucket = byScope.get(key) ?? { scope: targetScope, items: [] };
        bucket.items.push(art);
        byScope.set(key, bucket);
      }
      for (const { scope, items } of byScope.values()) {
        await this.stateProvider.writeArtifacts(scope, items);
      }
    }
    if (snapshot.longTermPlans) {
      const byScope = new Map<string, { scope: ProfileScope; items: LongTermPlanRecord[] }>();
      for (const plan of Object.values(snapshot.longTermPlans)) {
        const targetScope = scopeOfRecord(plan, profileScope);
        const key = scopeKeyOf(targetScope);
        const bucket = byScope.get(key) ?? { scope: targetScope, items: [] };
        bucket.items.push(plan);
        byScope.set(key, bucket);
      }
      for (const { scope, items } of byScope.values()) {
        await this.stateProvider.writeLongTermPlans(scope, items);
      }
    }
  }

  async unbind(input: WebDavUnbindInput): Promise<WebDavUnbindResult> {
    if (input.clearRemote && input.confirmSpaceId !== this.config.spaceId) {
      return {
        unbound: false,
        remoteCleared: false,
        error: 'SPACE_ID_CONFIRMATION_MISMATCH',
      };
    }
    const prevSpaceId = this.config.spaceId;
    const res = await this.bridge.unbind(input);
    if (res.unbound) {
      if (prevSpaceId) {
        await this.stateProvider.clearBaseline(prevSpaceId);
      }
      this.config = await this.bridge.getConfig();
      this.alignScheduleDeviceId();
      this.firstSyncPreview = null;
      this.activeConflicts = [];
      this.pendingFirstSyncContext = null;
      this.pendingDirty.clear();
      this.lastError = null;
      this.lastErrorCode = null;
      this.state = this.recomputeIdleState();
      this.emit();
    }
    return res;
  }
}

// ============================================================================
// Live Application State Provider & Shared Singleton
// ============================================================================

export function createLiveLocalSyncStateProvider(): LocalSyncStateProvider {
  return {
    getProfileScope() {
      return { profileId: 'default', region: 'CN' };
    },
    async listAvailableProfileScopes() {
      const detected: ProfileScope[] = [];
      try {
        const [{ useAppStore }, { resolveGameRegionFromInstance }] = await Promise.all([
          import('../../stores/appStore'),
          import('../ai/profileScopeResolver'),
        ]);
        const { instances } = useAppStore.getState();
        for (const inst of instances) {
          detected.push({
            profileId: inst.id?.trim() || 'default',
            region: resolveGameRegionFromInstance(inst),
          });
        }
      } catch {
        // Ignore if appStore is unavailable in isolated environment
      }
      if (typeof window !== 'undefined' && '__FGAA_ANDROID__' in window) {
        try {
          const { useAndroidServerStore } = await import('../../stores/androidServerStore');
          const androidRegion = useAndroidServerStore.getState().region as AiRegion;
          detected.push({ profileId: 'default', region: androidRegion || 'CN' });
        } catch {
          // Ignore if androidServerStore is unavailable
        }
      }
      if (detected.length === 0) {
        return [{ profileId: 'default', region: 'CN' }];
      }
      return normalizeWebDavLinkedScopes(detected, 'default', 'CN').map((s) => ({
        profileId: s.profileId,
        region: s.region as AiRegion,
      }));
    },
    async readBattleLibrary() {
      const { useBattleStore } = await import('../battleStore');
      return useBattleStore.getState().exportForSync();
    },
    async writeBattleLibrary(library) {
      const { useBattleStore } = await import('../battleStore');
      await useBattleStore.getState().applySyncedLibrary(library);
    },
    async listCustomSupportImages() {
      if (!isTauri()) return [];
      const results: CustomSupportImageData[] = [];
      for (const kind of ['servant', 'ce', 'friend'] as const) {
        try {
          const files = await invoke<string[]>('fgaa_list_support_image_files', { kind });
          for (const name of files) {
            try {
              const dataUrl = await invoke<string>('fgaa_preview_support_image', { kind, name });
              const base64Png = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
              if (base64Png) {
                results.push({ kind, name, base64Png });
              }
            } catch {
              // Skip unreadable image file
            }
          }
        } catch {
          // Ignore unavailable category
        }
      }
      return results;
    },
    async importCustomSupportImage(img) {
      if (!isTauri()) return;
      try {
        await invoke('fgaa_import_support_image', {
          kind: img.kind,
          name: img.name,
          data: img.base64Png,
        });
      } catch {
        // Already exists or invalid; ignore duplicate preserve errors
      }
    },
    async readGlobalSettings() {
      const [
        { useAppStore },
        { useFgaaSettingsStore },
        { loadEditorPreferences },
        { exportChaldeaSettingsForSync },
        { getCachedAiHostConfig, loadAiHostConfig },
      ] = await Promise.all([
        import('../../stores/appStore'),
        import('../../stores/fgaaSettingsStore'),
        import('../editorPreferences'),
        import('../chaldeaSettings'),
        import('../ai/aiHostBridge'),
      ]);
      const app = useAppStore.getState();
      const fgaState = useFgaaSettingsStore.getState();
      let chaldea: ChaldeaSettings | undefined;
      try {
        chaldea = await exportChaldeaSettingsForSync();
      } catch {
        chaldea = undefined;
      }
      let ai: AiHostConfig | undefined;
      try {
        ai = isTauri() ? await loadAiHostConfig() : getCachedAiHostConfig();
      } catch {
        ai = getCachedAiHostConfig();
      }
      return {
        mxuRaw: {
          theme: app.theme,
          accentColor: app.accentColor,
          skinId: app.skinId,
          skinReducedMotion: app.skinReducedMotion,
          language: app.language,
          backgroundOpacity: app.backgroundOpacity,
          confirmBeforeDelete: app.confirmBeforeDelete,
          maxLogsPerInstance: app.maxLogsPerInstance,
          autoClearLogsOnLaunch: app.autoClearLogsOnLaunch,
          scheduledUpdateCheckEnabled: app.scheduledUpdateCheckEnabled,
          scheduledUpdateCheckTime: app.scheduledUpdateCheckTime,
          showOptionPreview: app.showOptionPreview,
          screenshotFrameRate: app.screenshotFrameRate,
          hotkeys: app.hotkeys,
          helpImproveSoftware: app.helpImproveSoftware,
          customAccents: app.customAccents as unknown as Array<Record<string, unknown>>,
          globalOptionValues: app.globalOptionValues as unknown as Record<string, unknown>,
        },
        fga: !fgaState.blocked ? fgaState.exportForSync() : undefined,
        editorPreferences: loadEditorPreferences(),
        chaldea,
        ai,
      };
    },
    async applyGlobalSettings(payload, guardedAiConfig) {
      const [
        { useAppStore },
        { useFgaaSettingsStore },
        { saveEditorPreferences },
        { applySyncedChaldeaSettings },
        { saveAiHostConfig },
      ] = await Promise.all([
        import('../../stores/appStore'),
        import('../../stores/fgaaSettingsStore'),
        import('../editorPreferences'),
        import('../chaldeaSettings'),
        import('../ai/aiHostBridge'),
      ]);
      if (payload.mxu) {
        const app = useAppStore.getState();
        if (payload.mxu.theme) app.setTheme(payload.mxu.theme);
        if (payload.mxu.accentColor) app.setAccentColor(payload.mxu.accentColor as typeof app.accentColor);
        if (payload.mxu.skinId) app.setSkinId(payload.mxu.skinId as typeof app.skinId);
        if (typeof payload.mxu.skinReducedMotion === 'boolean') {
          app.setSkinReducedMotion(payload.mxu.skinReducedMotion);
        }
        if (payload.mxu.language) app.setLanguage(payload.mxu.language);
        if (typeof payload.mxu.backgroundOpacity === 'number') {
          app.setBackgroundOpacity(payload.mxu.backgroundOpacity);
        }
        if (typeof payload.mxu.confirmBeforeDelete === 'boolean') {
          app.setConfirmBeforeDelete(payload.mxu.confirmBeforeDelete);
        }
        if (typeof payload.mxu.maxLogsPerInstance === 'number') {
          app.setMaxLogsPerInstance(payload.mxu.maxLogsPerInstance);
        }
        if (typeof payload.mxu.autoClearLogsOnLaunch === 'boolean') {
          app.setAutoClearLogsOnLaunch(payload.mxu.autoClearLogsOnLaunch);
        }
        if (typeof payload.mxu.scheduledUpdateCheckEnabled === 'boolean') {
          app.setScheduledUpdateCheckEnabled(payload.mxu.scheduledUpdateCheckEnabled);
        }
        if (typeof payload.mxu.scheduledUpdateCheckTime === 'string') {
          app.setScheduledUpdateCheckTime(payload.mxu.scheduledUpdateCheckTime);
        }
        if (typeof payload.mxu.showOptionPreview === 'boolean') {
          app.setShowOptionPreview(payload.mxu.showOptionPreview);
        }
        if (payload.mxu.screenshotFrameRate) {
          app.setScreenshotFrameRate(payload.mxu.screenshotFrameRate);
        }
        if (payload.mxu.hotkeys) {
          app.setHotkeys(payload.mxu.hotkeys);
        }
        if (typeof payload.mxu.helpImproveSoftware === 'boolean') {
          app.setHelpImproveSoftware(payload.mxu.helpImproveSoftware);
        }
        if (payload.mxu.globalOptionValues && isPlainObject(payload.mxu.globalOptionValues)) {
          for (const [k, v] of Object.entries(payload.mxu.globalOptionValues)) {
            app.setGlobalOptionValue(k, v as OptionValue);
          }
        }
      }
      if (payload.fga) {
        try {
          await useFgaaSettingsStore.getState().applySyncedGlobals(payload.fga);
        } catch {
          // Ignore if FGA storage is not ready
        }
      }
      if (payload.editorPreferences) {
        saveEditorPreferences(payload.editorPreferences);
      }
      if (payload.chaldea) {
        try {
          await applySyncedChaldeaSettings(payload.chaldea);
        } catch {
          // Ignore if Chaldea module is unavailable
        }
      }
      if (guardedAiConfig) {
        await saveAiHostConfig(guardedAiConfig);
      }
    },
    async readSchedules() {
      const { useAppStore } = await import('../../stores/appStore');
      const { instances } = useAppStore.getState();
      const map = new Map<string, SchedulePolicy>();
      for (const inst of instances) {
        for (const policy of inst.schedulePolicies ?? []) {
          map.set(policy.id, structuredClone(policy));
        }
      }
      return [...map.values()];
    },
    async writeSchedules(policies) {
      const { useAppStore } = await import('../../stores/appStore');
      const store = useAppStore.getState();
      const target = store.getActiveInstance() ?? store.instances[0];
      if (!target) return;
      store.updateInstance(target.id, { schedulePolicies: structuredClone(policies) });
    },
    async readAccountSnapshot(scope) {
      const { getSharedAiRuntime } = await import('../ai/aiHostBridge');
      return getSharedAiRuntime().snapshotStore.exportForSync(scope);
    },
    async writeAccountSnapshot(scope, snapshot) {
      const { getSharedAiRuntime } = await import('../ai/aiHostBridge');
      getSharedAiRuntime().snapshotStore.applySyncedSnapshot(scope, snapshot);
    },
    async readAccountMemories(scope) {
      const { getSharedAiRuntime } = await import('../ai/aiHostBridge');
      return getSharedAiRuntime().memoryStore.exportForSync(scope);
    },
    async writeAccountMemories(scope, entries) {
      const { getSharedAiRuntime } = await import('../ai/aiHostBridge');
      getSharedAiRuntime().memoryStore.applySyncedEntries(scope, entries);
    },
    async readChatSessions(scope) {
      const { sharedChatSessionStore } = await import('../ai/aiHostBridge');
      return sharedChatSessionStore.exportSessionsForSync(scope);
    },
    async writeChatSessions(scope, sessions) {
      const { sharedChatSessionStore } = await import('../ai/aiHostBridge');
      sharedChatSessionStore.applySyncedSessions(scope, sessions);
    },
    async readArtifacts(scope) {
      const { sharedArtifactStore } = await import('../ai/aiHostBridge');
      return sharedArtifactStore.exportForSync(scope);
    },
    async writeArtifacts(scope, artifacts) {
      const { sharedArtifactStore } = await import('../ai/aiHostBridge');
      sharedArtifactStore.applySyncedArtifacts(scope, artifacts);
    },
    async readLongTermPlans(scope) {
      const { sharedPlanStore } = await import('../ai/aiHostBridge');
      return sharedPlanStore.exportForSync(scope);
    },
    async writeLongTermPlans(scope, plans) {
      const { sharedPlanStore } = await import('../ai/aiHostBridge');
      sharedPlanStore.applySyncedPlans(scope, plans);
    },
    async loadBaseline(spaceId) {
      return safeReadBaselineLs(spaceId);
    },
    async saveBaseline(spaceId, baseline) {
      safeWriteBaselineLs(spaceId, baseline);
    },
    async clearBaseline(spaceId) {
      safeClearBaselineLs(spaceId);
    },
  };
}

let sharedCoordinator: WebDavSyncCoordinator | null = null;

export function getSharedSyncCoordinator(): WebDavSyncCoordinator {
  if (!sharedCoordinator) {
    sharedCoordinator = new WebDavSyncCoordinator({
      stateProvider: createLiveLocalSyncStateProvider(),
    });
  }
  return sharedCoordinator;
}
