import test from 'node:test';
import assert from 'node:assert/strict';
import type { BattleLibrary } from '../../src/fgaa/battleLibrary';
import { AccountMemoryStore } from '../../src/fgaa/ai/accountMemory';
import { AccountSnapshotStore } from '../../src/fgaa/ai/accountSnapshot';
import { ArtifactStore } from '../../src/fgaa/ai/artifactStore';
import { ChatSessionStore } from '../../src/fgaa/ai/chatSessionStore';
import { LongTaskCenter } from '../../src/fgaa/ai/longTaskCenter';
import { LongTermPlanStore } from '../../src/fgaa/ai/longTermPlanner';
import { DEFAULT_AI_HOST_CONFIG, type AiHostConfig, type ProfileScope } from '../../src/fgaa/ai/types';
import type { SchedulePolicy } from '../../src/types/interface';
import {
  acknowledgeScheduleOnExecutor,
  applyScheduleEditFromDevice,
  canTransferScheduleExecutor,
  computeStableBatchId,
  confirmScheduleDeactivation,
  contentDigest,
  evaluateMissingBattleAssets,
  evaluateSchedulePolicyExecution,
  exportGlobalSettingsForSync,
  findForbiddenSyncKeys,
  getLocalScheduleDeviceId,
  makeOpaqueObjectId,
  makeSupportBlobId,
  stableHashHex,
  transferScheduleExecutor,
} from '../../src/fgaa/sync/syncAdapters';
import {
  notifySyncDirty,
  WebDavSyncCoordinator,
  type CustomSupportImageData,
  type LocalSyncStateProvider,
} from '../../src/fgaa/sync/syncCoordinator';
import {
  DEFAULT_WEBDAV_SYNC_SCOPES,
  type GuardedAiProviderConfig,
  type LocalSyncBaselineState,
  type SaveWebDavConfigInput,
  type SyncedGlobalSettingsPayload,
  type WebDavBackupSnapshotMeta,
  type WebDavConfigView,
  type WebDavRecoveryPointMeta,
  type WebDavRemoteManifest,
  type WebDavSyncScopes,
} from '../../src/fgaa/sync/types';
import type { WebDavHostBridge } from '../../src/fgaa/sync/webdavBridge';

// ============================================================================
// Shared In-Memory Mock WebDAV Cloud Server + Per-Device Bridges & State Stores
// ============================================================================

interface MockCloudSpace {
  spaceId: string;
  etag: string | null;
  manifest: WebDavRemoteManifest | null;
  objects: Map<string, { revision: string; category: string; encrypted: boolean; deleted: boolean; payload: unknown; passphrase: string | null }>;
  blobs: Map<string, { dataBase64: string; mimeType: string; encrypted: boolean; required: boolean; category: string; sha256: string; sizeBytes: number; passphrase: string | null }>;
  backups: Map<string, { meta: WebDavBackupSnapshotMeta; payload: unknown }>;
}

class MockWebDavCloudServer {
  spaces = new Map<string, MockCloudSpace>();
  supportsConditionalWrite = true;
  failNextCommitWithNetworkError = false;
  injectCasConflictOnce = false;
  injectedConflictUpdater: ((space: MockCloudSpace) => void) | null = null;
  overrideManifestSchemaVersion: number | null = null;
  private etagSeq = 0;

  nextEtag(): string {
    return `"etag-${++this.etagSeq}"`;
  }

  getOrCreateSpace(spaceId: string): MockCloudSpace {
    let sp = this.spaces.get(spaceId);
    if (!sp) {
      sp = {
        spaceId,
        etag: null,
        manifest: null,
        objects: new Map(),
        blobs: new Map(),
        backups: new Map(),
      };
      this.spaces.set(spaceId, sp);
    }
    return sp;
  }

  createDeviceBridge(opts: {
    deviceId: string;
    deviceName: string;
    passphrase?: string | null;
    scopes?: Partial<WebDavSyncScopes>;
  }): {
    bridge: WebDavHostBridge;
    recoveryPoints: Map<string, { meta: WebDavRecoveryPointMeta; payload: unknown }>;
    getConfigRef: () => WebDavConfigView;
    setPassphrase: (p: string | null) => void;
  } {
    let passphrase: string | null = opts.passphrase ?? 'unlock-secret-123';
    let password: string | null = 'app-password-xyz';
    const recoveryPoints = new Map<string, { meta: WebDavRecoveryPointMeta; payload: unknown }>();
    let rpSeq = 0;

    let config: WebDavConfigView = {
      version: 1,
      enabled: true,
      paused: false,
      baseUrl: 'https://dav.example.test/remote.php/dav/files/player/',
      username: 'player',
      remoteDir: '/FGAA',
      spaceId: null,
      deviceId: opts.deviceId,
      deviceName: opts.deviceName,
      linkedProfileId: 'profile-main',
      linkedRegion: 'CN',
      wifiOnlyAttachments: true,
      scopes: { ...DEFAULT_WEBDAV_SYNC_SCOPES, ...(opts.scopes ?? {}) },
      supportsConditionalWrite: this.supportsConditionalWrite,
      lastSyncedAt: null,
      lastRemoteEtag: null,
      hasPassword: true,
      passwordHint: '****xyz',
      hasPassphrase: Boolean(passphrase),
      passphraseHint: passphrase ? '****123' : null,
      credentialBackend: 'mock_vault',
    };

    const bridge: WebDavHostBridge = {
      async getConfig() {
        return structuredClone(config);
      },
      async saveConfig(input: SaveWebDavConfigInput) {
        if (input.password !== undefined) {
          password = input.password;
          config.hasPassword = Boolean(password);
          config.passwordHint = password ? `****${password.slice(-3)}` : null;
        }
        if (input.clearPassword) {
          password = null;
          config.hasPassword = false;
          config.passwordHint = null;
        }
        if (input.passphrase !== undefined) {
          passphrase = input.passphrase;
          config.hasPassphrase = Boolean(passphrase);
          config.passphraseHint = passphrase ? `****${passphrase.slice(-3)}` : null;
        }
        if (input.clearPassphrase) {
          passphrase = null;
          config.hasPassphrase = false;
          config.passphraseHint = null;
        }
        config = {
          ...config,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.paused !== undefined ? { paused: input.paused } : {}),
          ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.remoteDir !== undefined ? { remoteDir: input.remoteDir } : {}),
          ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
          ...(input.deviceName !== undefined ? { deviceName: input.deviceName } : {}),
          ...(input.linkedProfileId !== undefined ? { linkedProfileId: input.linkedProfileId } : {}),
          ...(input.linkedRegion !== undefined ? { linkedRegion: input.linkedRegion } : {}),
          ...(input.linkedScopes !== undefined
            ? { linkedScopes: structuredClone(input.linkedScopes) }
            : {}),
          ...(input.wifiOnlyAttachments !== undefined ? { wifiOnlyAttachments: input.wifiOnlyAttachments } : {}),
          ...(input.scopes ? { scopes: { ...config.scopes, ...input.scopes } } : {}),
          ...(input.supportsConditionalWrite !== undefined
            ? { supportsConditionalWrite: input.supportsConditionalWrite }
            : {}),
          ...(input.lastSyncedAt !== undefined ? { lastSyncedAt: input.lastSyncedAt } : {}),
          ...(input.lastRemoteEtag !== undefined ? { lastRemoteEtag: input.lastRemoteEtag } : {}),
        };
        return structuredClone(config);
      },
      testConnection: async () => {
        return {
          ok: true,
          supportsConditionalWrite: this.supportsConditionalWrite,
          canRead: true,
          canWrite: true,
          canCleanup: true,
          degradedReason: this.supportsConditionalWrite
            ? null
            : 'Server lacks strong ETag If-Match support',
          spaces: [...this.spaces.values()].map((s) => ({
            spaceId: s.spaceId,
            manifestPresent: Boolean(s.manifest),
            schemaVersion: s.manifest?.schemaVersion ?? null,
            updatedAt: s.manifest?.updatedAt ?? null,
            devicesCount: s.manifest ? Object.keys(s.manifest.devices).length : 0,
            commitId: s.manifest?.commitId ?? null,
          })),
          error: null,
        };
      },
      initOrJoinSpace: async (input) => {
        const spaceId =
          input.mode === 'join' && input.spaceId
            ? input.spaceId
            : input.spaceId || `space_${Date.now().toString(36)}`;
        const space = this.getOrCreateSpace(spaceId);
        if (input.passphrase) {
          passphrase = input.passphrase;
          config.hasPassphrase = true;
        }
        config.spaceId = spaceId;
        config.deviceName = input.deviceName;
        if (input.linkedProfileId !== undefined) config.linkedProfileId = input.linkedProfileId;
        if (input.linkedRegion !== undefined) config.linkedRegion = input.linkedRegion;
        if (input.linkedScopes !== undefined) {
          config.linkedScopes = structuredClone(input.linkedScopes);
        }
        config.supportsConditionalWrite = this.supportsConditionalWrite;
        return {
          spaceId,
          deviceId: config.deviceId,
          deviceName: config.deviceName,
          created: input.mode === 'create',
          supportsConditionalWrite: this.supportsConditionalWrite,
          remoteManifestExists: Boolean(space.manifest),
          remoteManifest: space.manifest ? structuredClone(space.manifest) : null,
          remoteEtag: space.etag,
        };
      },
      fetchRemoteManifest: async (spaceIdArg) => {
        const sid = spaceIdArg ?? config.spaceId;
        if (!sid || !this.spaces.has(sid)) {
          return {
            exists: false,
            compatible: true,
            schemaVersion: null,
            supportedSchemaVersion: 1,
            etag: null,
            strongEtag: this.supportsConditionalWrite,
            manifest: null,
            error: null,
          };
        }
        const sp = this.spaces.get(sid)!;
        if (!sp.manifest) {
          return {
            exists: false,
            compatible: true,
            schemaVersion: null,
            supportedSchemaVersion: 1,
            etag: null,
            strongEtag: this.supportsConditionalWrite,
            manifest: null,
            error: null,
          };
        }
        const sv = this.overrideManifestSchemaVersion ?? sp.manifest.schemaVersion;
        const compatible = sv <= 1;
        return {
          exists: true,
          compatible,
          schemaVersion: sv,
          supportedSchemaVersion: 1,
          etag: sp.etag,
          strongEtag: this.supportsConditionalWrite,
          manifest: compatible ? structuredClone(sp.manifest) : null,
          error: compatible ? null : `Unsupported remote schema v${sv}`,
        };
      },
      putObjectsAndCommit: async (input) => {
        if (this.failNextCommitWithNetworkError) {
          this.failNextCommitWithNetworkError = false;
          throw new Error('WEBDAV_NETWORK_ERROR: simulated upload interruption');
        }
        const sid = input.spaceId ?? config.spaceId!;
        const sp = this.getOrCreateSpace(sid);

        // Simulate concurrent CAS 412 race once if requested
        if (this.injectCasConflictOnce) {
          this.injectCasConflictOnce = false;
          this.injectedConflictUpdater?.(sp);
          sp.etag = this.nextEtag();
          return {
            committed: false,
            newEtag: null,
            conflict: true,
            conflictRemoteManifest: sp.manifest ? structuredClone(sp.manifest) : null,
            conflictRemoteEtag: sp.etag,
            uploadedObjects: [],
            uploadedBlobs: [],
            error: 'HTTP 412 Precondition Failed',
          };
        }

        // Enforce strong ETag CAS check (If-None-Match: * for first create, If-Match for update)
        if (sp.etag !== (input.expectedEtag ?? null)) {
          return {
            committed: false,
            newEtag: null,
            conflict: true,
            conflictRemoteManifest: sp.manifest ? structuredClone(sp.manifest) : null,
            conflictRemoteEtag: sp.etag,
            uploadedObjects: [],
            uploadedBlobs: [],
            error: 'HTTP 412 Precondition Failed',
          };
        }

        for (const obj of input.objects) {
          sp.objects.set(`${obj.objectId}@${obj.revision}`, {
            revision: obj.revision,
            category: obj.category,
            encrypted: obj.encrypted,
            deleted: Boolean(obj.deleted),
            payload: structuredClone(obj.payload),
            passphrase: obj.encrypted ? passphrase : null,
          });
        }
        for (const blob of input.blobs ?? []) {
          sp.blobs.set(blob.blobId, {
            dataBase64: blob.dataBase64,
            mimeType: blob.mimeType,
            encrypted: blob.encrypted,
            required: blob.required,
            category: blob.category,
            sha256: stableHashHex(blob.dataBase64),
            sizeBytes: Math.ceil((blob.dataBase64.length * 3) / 4),
            passphrase: blob.encrypted ? passphrase : null,
          });
        }

        sp.manifest = structuredClone(input.manifest);
        sp.etag = this.nextEtag();
        return {
          committed: true,
          newEtag: sp.etag,
          conflict: false,
          conflictRemoteManifest: null,
          conflictRemoteEtag: null,
          uploadedObjects: input.objects.map((o) => o.objectId),
          uploadedBlobs: (input.blobs ?? []).map((b) => b.blobId),
          error: null,
        };
      },
      pullStagingBundle: async (input) => {
        const sid = input.spaceId ?? config.spaceId!;
        const sp = this.spaces.get(sid);
        if (!sp || !sp.manifest) {
          return {
            ok: true,
            etag: null,
            manifest: null,
            objects: [],
            blobs: [],
            deferredBlobs: [],
            missingOptionalBlobs: [],
            missingRequiredBlobs: [],
            errorCode: null,
            error: null,
          };
        }
        const sv = this.overrideManifestSchemaVersion ?? sp.manifest.schemaVersion;
        if (sv > 1) {
          return {
            ok: false,
            etag: sp.etag,
            manifest: null,
            objects: [],
            blobs: [],
            deferredBlobs: [],
            missingOptionalBlobs: [],
            missingRequiredBlobs: [],
            errorCode: 'WEBDAV_UNSUPPORTED_SCHEMA_VERSION',
            error: `Unsupported schema v${sv}`,
          };
        }

        const objects = [];
        for (const [objId, meta] of Object.entries(sp.manifest.objects)) {
          if (input.objectIds && !input.objectIds.includes(objId)) continue;
          const stored = sp.objects.get(`${objId}@${meta.revision}`);
          if (!stored) continue;
          if (stored.encrypted && stored.passphrase !== passphrase) {
            return {
              ok: false,
              etag: sp.etag,
              manifest: null,
              objects: [],
              blobs: [],
              deferredBlobs: [],
              missingOptionalBlobs: [],
              missingRequiredBlobs: [],
              errorCode: 'WEBDAV_DECRYPT_FAILED',
              error: 'Wrong client encryption passphrase',
            };
          }
          objects.push({
            objectId: objId,
            revision: meta.revision,
            category: meta.category,
            encrypted: meta.encrypted,
            deleted: meta.deleted,
            sha256: meta.sha256,
            payload: structuredClone(stored.payload),
          });
        }

        const blobs = [];
        const deferredBlobs: string[] = [];
        const missingOptionalBlobs: string[] = [];
        const missingRequiredBlobs: string[] = [];
        for (const [blobId, bMeta] of Object.entries(sp.manifest.blobs)) {
          if (!bMeta.required && input.wifiOnlyAttachments && input.isMeteredNetwork) {
            deferredBlobs.push(blobId);
            continue;
          }
          const stored = sp.blobs.get(blobId);
          if (!stored) {
            if (bMeta.required) missingRequiredBlobs.push(blobId);
            else missingOptionalBlobs.push(blobId);
            continue;
          }
          if (stored.encrypted && stored.passphrase !== passphrase) {
            return {
              ok: false,
              etag: sp.etag,
              manifest: null,
              objects: [],
              blobs: [],
              deferredBlobs: [],
              missingOptionalBlobs: [],
              missingRequiredBlobs: [],
              errorCode: 'WEBDAV_DECRYPT_FAILED',
              error: 'Wrong passphrase for blob',
            };
          }
          blobs.push({
            blobId,
            mimeType: stored.mimeType,
            encrypted: stored.encrypted,
            required: stored.required,
            category: stored.category,
            sha256: stored.sha256,
            sizeBytes: stored.sizeBytes,
            dataBase64: stored.dataBase64,
          });
        }

        return {
          ok: true,
          etag: sp.etag,
          manifest: structuredClone(sp.manifest),
          objects,
          blobs,
          deferredBlobs,
          missingOptionalBlobs,
          missingRequiredBlobs,
          errorCode: null,
          error: null,
        };
      },
      listRecoveryPoints: async () => [...recoveryPoints.values()].map((r) => structuredClone(r.meta)),
      createRecoveryPoint: async (input) => {
        const id = `rp_${++rpSeq}`;
        const raw = JSON.stringify(input.payload);
        const meta: WebDavRecoveryPointMeta = {
          id,
          createdAt: new Date().toISOString(),
          reason: input.reason,
          spaceId: config.spaceId,
          deviceId: config.deviceId,
          summary: input.summary ?? input.reason,
          sizeBytes: raw.length,
          itemCount: input.itemCount ?? 0,
          sha256: stableHashHex(raw),
        };
        recoveryPoints.set(id, { meta, payload: structuredClone(input.payload) });
        return structuredClone(meta);
      },
      restoreRecoveryPoint: async (pointId) => {
        const found = recoveryPoints.get(pointId);
        if (!found) throw new Error(`RECOVERY_POINT_NOT_FOUND:${pointId}`);
        return structuredClone(found);
      },
      unbind: async (input) => {
        const prevSpace = config.spaceId;
        let remoteCleared = false;
        if (input.clearRemote) {
          if (input.confirmSpaceId !== prevSpace) {
            return { unbound: false, remoteCleared: false, error: 'CONFIRM_SPACE_ID_MISMATCH' };
          }
          if (prevSpace) {
            this.spaces.delete(prevSpace);
            remoteCleared = true;
          }
        }
        config.enabled = false;
        config.spaceId = null;
        config.lastRemoteEtag = null;
        config.hasPassword = false;
        config.hasPassphrase = false;
        return { unbound: true, remoteCleared, error: null };
      },
      uploadBackupSnapshot: async (input) => {
        const sid = config.spaceId ?? 'backup-default';
        const sp = this.getOrCreateSpace(sid);
        const snapshotId = `snap_${Date.now().toString(36)}_${sp.backups.size + 1}`;
        const raw = JSON.stringify(input.payload);
        const sha = stableHashHex(raw);
        const meta: WebDavBackupSnapshotMeta = {
          snapshotId,
          remotePath: `${config.remoteDir}/FGAA/v1/backups/${snapshotId}/snapshot.json`,
          label: input.label ?? null,
          createdAt: new Date().toISOString(),
          sizeBytes: raw.length,
          encrypted: input.encrypt,
          schemaVersion: 1,
        };
        sp.backups.set(snapshotId, { meta, payload: structuredClone(input.payload) });
        return {
          snapshotId,
          remotePath: meta.remotePath,
          createdAt: meta.createdAt,
          sizeBytes: meta.sizeBytes,
          sha256: sha,
          encrypted: meta.encrypted,
        };
      },
      listBackupSnapshots: async () => {
        const sid = config.spaceId ?? 'backup-default';
        const sp = this.spaces.get(sid);
        return sp ? [...sp.backups.values()].map((b) => structuredClone(b.meta)) : [];
      },
      downloadBackupSnapshot: async (snapshotId) => {
        const sid = config.spaceId ?? 'backup-default';
        const sp = this.spaces.get(sid);
        const found = sp?.backups.get(snapshotId);
        if (!found) throw new Error('BACKUP_NOT_FOUND');
        return {
          snapshotId: found.meta.snapshotId,
          createdAt: found.meta.createdAt,
          label: found.meta.label,
          encrypted: found.meta.encrypted,
          sha256: stableHashHex(JSON.stringify(found.payload)),
          payload: structuredClone(found.payload),
        };
      },
    };

    return {
      bridge,
      recoveryPoints,
      getConfigRef: () => config,
      setPassphrase: (p: string | null) => {
        passphrase = p;
        config.hasPassphrase = Boolean(p);
      },
    };
  }
}

interface SimulatedDeviceHarness {
  deviceId: string;
  scope: ProfileScope;
  battleLibrary: BattleLibrary;
  customSupportImages: CustomSupportImageData[];
  localDeviceSecretsAndPrefs: {
    savedDevice: { adbSerial: string };
    controllerId: string;
    windowSize: { width: number; height: number };
    mirrorChyan: { cdk: string; githubPat: string };
    proxy: { url: string };
    apiKeyPlaintext: string;
  };
  mxuSettings: Record<string, unknown>;
  aiHostConfig: AiHostConfig & { providers: GuardedAiProviderConfig[] };
  schedules: SchedulePolicy[];
  snapshotStore: AccountSnapshotStore;
  memoryStore: AccountMemoryStore;
  chatStore: ChatSessionStore;
  artifactStore: ArtifactStore;
  planStore: LongTermPlanStore;
  longTaskCenter: LongTaskCenter;
  baselines: Map<string, LocalSyncBaselineState>;
  stateProvider: LocalSyncStateProvider;
  coordinator: WebDavSyncCoordinator;
  recoveryPoints: Map<string, { meta: WebDavRecoveryPointMeta; payload: unknown }>;
  setPassphrase: (p: string | null) => void;
}

function createDeviceHarness(
  server: MockWebDavCloudServer,
  opts: {
    deviceId: string;
    deviceName: string;
    platform: 'windows' | 'android';
    scopes?: Partial<WebDavSyncScopes>;
    empty?: boolean;
  },
): SimulatedDeviceHarness {
  const scope: ProfileScope = { profileId: 'profile-main', region: 'CN' };
  const devBridge = server.createDeviceBridge({
    deviceId: opts.deviceId,
    deviceName: opts.deviceName,
    scopes: opts.scopes,
  });

  const harness: SimulatedDeviceHarness = {
    deviceId: opts.deviceId,
    scope,
    battleLibrary: { version: 1, entries: [] },
    customSupportImages: [],
    localDeviceSecretsAndPrefs: {
      savedDevice: { adbSerial: opts.platform === 'windows' ? '127.0.0.1:16384' : 'android-local' },
      controllerId: opts.platform === 'windows' ? 'ctrl-win-mumu' : 'ctrl-android-local',
      windowSize: opts.platform === 'windows' ? { width: 1440, height: 900 } : { width: 412, height: 915 },
      mirrorChyan: { cdk: `SECRET-CDK-${opts.deviceId}`, githubPat: `ghp_${opts.deviceId}_secret` },
      proxy: { url: `http://127.0.0.1:${opts.platform === 'windows' ? 7890 : 7891}` },
      apiKeyPlaintext: `sk-local-secret-${opts.deviceId}`,
    },
    mxuSettings: opts.empty
      ? {}
      : {
          theme: opts.platform === 'windows' ? 'dark' : 'light',
          language: 'zh-CN',
          // Local-only fields mixed in to verify they are NEVER exported or overwritten!
          windowSize: { width: 1440, height: 900 },
          mirrorChyan: { cdk: `SECRET-CDK-${opts.deviceId}` },
          proxy: { url: 'http://127.0.0.1:7890' },
          savedDevice: { adbSerial: '127.0.0.1:16384' },
        },
    aiHostConfig: {
      ...structuredClone(DEFAULT_AI_HOST_CONFIG),
      enabled: !opts.empty,
      providers: opts.empty
        ? []
        : [
            {
              id: 'prov_main',
              name: 'Official OpenAI',
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-4o-mini',
              models: ['gpt-4o-mini'],
              allowAccountSummary: false,
              supportsTools: true,
              supportsVision: false,
              hasApiKey: true,
              apiKeyHint: `****${opts.deviceId.slice(-4)}`,
            },
          ],
    },
    schedules: [],
    snapshotStore: new AccountSnapshotStore(),
    memoryStore: new AccountMemoryStore(),
    chatStore: new ChatSessionStore(),
    artifactStore: new ArtifactStore(),
    planStore: new LongTermPlanStore(),
    longTaskCenter: new LongTaskCenter(),
    baselines: new Map(),
    stateProvider: null as unknown as LocalSyncStateProvider,
    coordinator: null as unknown as WebDavSyncCoordinator,
    recoveryPoints: devBridge.recoveryPoints,
    setPassphrase: devBridge.setPassphrase,
  };

  harness.stateProvider = {
    getProfileScope: () => harness.scope,
    readBattleLibrary: async () => structuredClone(harness.battleLibrary),
    writeBattleLibrary: async (lib) => {
      harness.battleLibrary = structuredClone(lib);
    },
    listCustomSupportImages: async () => structuredClone(harness.customSupportImages),
    importCustomSupportImage: async (img) => {
      if (
        !harness.customSupportImages.some((i) => i.kind === img.kind && i.name === img.name)
      ) {
        harness.customSupportImages.push(structuredClone(img));
      }
    },
    readGlobalSettings: async () => ({
      mxuRaw: Object.keys(harness.mxuSettings).length > 0 ? harness.mxuSettings : undefined,
      ai: harness.aiHostConfig.providers.length > 0 ? harness.aiHostConfig : undefined,
    }),
    applyGlobalSettings: async (payload, guardedAi) => {
      if (payload.mxu) {
        // Preserve local-only fields while applying portable ones!
        harness.mxuSettings = {
          ...harness.mxuSettings,
          ...payload.mxu,
        };
      }
      if (guardedAi) {
        harness.aiHostConfig = structuredClone(guardedAi);
      } else if (payload.ai && harness.aiHostConfig.providers.length === 0) {
        harness.aiHostConfig = {
          ...harness.aiHostConfig,
          enabled: payload.ai.enabled,
          providers: payload.ai.providers.map((p) => ({
            ...p,
            hasApiKey: false,
            apiKeyHint: null,
          })),
        };
      }
    },
    readSchedules: async () => structuredClone(harness.schedules),
    writeSchedules: async (policies) => {
      harness.schedules = structuredClone(policies);
    },
    readAccountSnapshot: async (s) => harness.snapshotStore.exportForSync(s),
    writeAccountSnapshot: async (s, snap) => harness.snapshotStore.applySyncedSnapshot(s, snap),
    readAccountMemories: async (s) => harness.memoryStore.exportForSync(s),
    writeAccountMemories: async (s, entries) => harness.memoryStore.applySyncedEntries(s, entries),
    readChatSessions: async (s) => harness.chatStore.exportSessionsForSync(s),
    writeChatSessions: async (s, sessions) => harness.chatStore.applySyncedSessions(s, sessions),
    readArtifacts: async (s) => harness.artifactStore.exportForSync(s),
    writeArtifacts: async (s, arts) => harness.artifactStore.applySyncedArtifacts(s, arts),
    readLongTermPlans: async (s) => harness.planStore.exportForSync(s),
    writeLongTermPlans: async (s, plans) => harness.planStore.applySyncedPlans(s, plans),
    loadBaseline: async (sid) => harness.baselines.get(sid) ?? null,
    saveBaseline: async (sid, b) => {
      harness.baselines.set(sid, structuredClone(b));
    },
    clearBaseline: async (sid) => {
      harness.baselines.delete(sid);
    },
  };

  harness.coordinator = new WebDavSyncCoordinator({
    bridge: devBridge.bridge,
    stateProvider: harness.stateProvider,
    debounceMs: 20,
    platform: opts.platform,
    syncLocalScheduleDeviceId: false,
  });

  return harness;
}

// ============================================================================
// Acceptance Test 1:
// PC creates team + custom support image -> Phone syncs & edits -> syncs back to PC
// Verify device connections, API keys, and local-only preferences are NOT overwritten!
// ============================================================================

test('Acceptance 1: PC battle + custom support image <-> Phone roundtrip preserves local keys & device bindings', async () => {
  const server = new MockWebDavCloudServer();
  const pc = createDeviceHarness(server, {
    deviceId: 'dev-pc-01',
    deviceName: 'Windows PC',
    platform: 'windows',
  });
  const phone = createDeviceHarness(server, {
    deviceId: 'dev-phone-01',
    deviceName: 'Android Phone',
    platform: 'android',
    empty: true,
  });

  await pc.coordinator.initialize();
  await phone.coordinator.initialize();

  // PC creates a space and a battle referencing a custom support image
  const { spaceId } = await pc.coordinator.initOrJoinSpace({
    mode: 'create',
    deviceName: 'Windows PC',
    linkedProfileId: 'profile-main',
    linkedRegion: 'CN',
  });

  pc.battleLibrary = {
    version: 1,
    entries: [
      {
        id: 'battle_90pp',
        data: {
          autoskill_name: '摩根不换人 90++',
          autoskill_cmd: 'a1,b1,c1,4,#,a2,4,#,a3,4',
          autoskill_notes: 'PC 初始建队',
          support_mode: 'Preferred',
          support_pref_servant_list: ['自定义/满配杀狐.png'],
        },
      },
    ],
  };
  pc.customSupportImages.push({
    kind: 'servant',
    name: '自定义/满配杀狐.png',
    base64Png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  });

  const pcSync1 = await pc.coordinator.syncNow('manual');
  assert.equal(pcSync1.ok, true);

  // Verify no secrets or local device info leaked to cloud
  const cloudSpace = server.spaces.get(spaceId)!;
  assert.ok(cloudSpace.manifest);
  for (const [, obj] of cloudSpace.objects) {
    assert.deepEqual(findForbiddenSyncKeys(obj.payload), []);
    const serialized = JSON.stringify(obj.payload);
    assert.equal(serialized.includes('SECRET-CDK'), false);
    assert.equal(serialized.includes('sk-local-secret'), false);
    assert.equal(serialized.includes('127.0.0.1:16384'), false);
  }

  // Phone joins space -> gets first-sync preview (empty new device must NOT wipe cloud!)
  const joinRes = await phone.coordinator.initOrJoinSpace({
    mode: 'join',
    spaceId,
    deviceName: 'Android Phone',
    linkedProfileId: 'profile-main',
    linkedRegion: 'CN',
  });
  assert.equal(joinRes.needsFirstSyncPreview, true);
  const phonePreview = phone.coordinator.getSnapshot().firstSyncPreview;
  assert.ok(phonePreview);
  assert.equal(phonePreview.isEmptyLocalDevice, true);
  assert.equal(phonePreview.remoteTotalItems >= 1, true);

  // Phone confirms first sync -> auto-creates recovery point and imports battle + custom support PNG!
  const phoneConfirm = await phone.coordinator.confirmFirstSync();
  assert.equal(phoneConfirm.ok, true);
  assert.equal(phone.recoveryPoints.size, 1);
  assert.equal(phone.battleLibrary.entries.length, 1);
  assert.equal(phone.battleLibrary.entries[0].data.autoskill_name, '摩根不换人 90++');
  assert.equal(phone.customSupportImages.length, 1);
  assert.equal(phone.customSupportImages[0].name, '自定义/满配杀狐.png');

  // Verify missing required battle image check blocks execution and provides repair entry
  const missingCheck = evaluateMissingBattleAssets({
    library: phone.battleLibrary,
    customRefsByEntryId: {
      battle_90pp: [
        {
          kind: 'servant',
          name: '自定义/满配杀狐.png',
          blobId: makeSupportBlobId('servant', '自定义/满配杀狐.png'),
          mimeType: 'image/png',
        },
      ],
    },
    localAvailableKeys: new Set(), // simulate missing locally
  });
  assert.deepEqual(missingCheck.blockedBattleIds, ['battle_90pp']);
  assert.equal(missingCheck.repairEntry, 'fgaa-sync');

  // Phone edits the battle notes & skill command, then syncs back to PC
  phone.battleLibrary.entries[0].data.autoskill_notes = '手机微调第三面补刀';
  phone.battleLibrary.entries[0].data.autoskill_cmd = 'a1,b1,c1,4,#,a2,4,#,a3,c2,4';
  const phoneSync2 = await phone.coordinator.syncNow('local_change');
  assert.equal(phoneSync2.ok, true);

  // PC pulls phone's edit
  const pcSync2 = await pc.coordinator.syncNow('foreground');
  assert.equal(pcSync2.ok, true);
  assert.equal(pc.battleLibrary.entries[0].data.autoskill_notes, '手机微调第三面补刀');
  assert.equal(pc.battleLibrary.entries[0].data.autoskill_cmd, 'a1,b1,c1,4,#,a2,4,#,a3,c2,4');

  // Confirm PC's device connection, API key hint, CDK, proxy & window size were NEVER overwritten!
  assert.equal(pc.aiHostConfig.providers[0].hasApiKey, true);
  assert.equal(pc.aiHostConfig.providers[0].apiKeyHint, '****c-01');
  assert.deepEqual(pc.mxuSettings.windowSize, { width: 1440, height: 900 });
  assert.deepEqual(pc.mxuSettings.savedDevice, { adbSerial: '127.0.0.1:16384' });
  assert.deepEqual(pc.mxuSettings.mirrorChyan, { cdk: 'SECRET-CDK-dev-pc-01' });
  assert.deepEqual(pc.mxuSettings.proxy, { url: 'http://127.0.0.1:7890' });
});

// ============================================================================
// Acceptance Test 2:
// Offline PC & Phone edit SAME battle skill sequence + concurrently continue SAME chat
// -> Both battle versions preserved (save_both), both chat branches preserved, ZERO AI calls!
// ============================================================================

test('Acceptance 2: Offline concurrent skill sequence edit + concurrent chat continuation preserves dual versions & branches with zero AI calls', async () => {
  const server = new MockWebDavCloudServer();
  const pc = createDeviceHarness(server, {
    deviceId: 'dev-pc-02',
    deviceName: 'PC',
    platform: 'windows',
    scopes: { aiChats: true },
  });
  const phone = createDeviceHarness(server, {
    deviceId: 'dev-phone-02',
    deviceName: 'Phone',
    platform: 'android',
    scopes: { aiChats: true },
    empty: true,
  });

  await pc.coordinator.initialize();
  await phone.coordinator.initialize();
  const { spaceId } = await pc.coordinator.initOrJoinSpace({
    mode: 'create',
    deviceName: 'PC',
  });

  // Initial shared baseline: 1 battle + 1 chat session
  pc.battleLibrary = {
    version: 1,
    entries: [
      {
        id: 'battle_shared',
        data: {
          autoskill_name: '术呆蓝卡队',
          autoskill_cmd: 'a1,b1,4,#,a2,4,#,a3,4',
        },
      },
    ],
  };
  const baseSession = pc.chatStore.createSession({
    scope: pc.scope,
    firstPromptTitle: '周回配队讨论',
    sessionId: 'sess_shared_1',
  });
  const rootUser = pc.chatStore.appendMessage(baseSession.sessionId, {
    parentId: null,
    role: 'user',
    content: '帮我看下 90++ 配队',
    status: 'completed',
  });
  const baseReply = pc.chatStore.appendMessage(baseSession.sessionId, {
    parentId: rootUser.id,
    role: 'assistant',
    content: '建议先用术呆双核方案。',
    status: 'completed',
  });

  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);
  await phone.coordinator.initOrJoinSpace({ mode: 'join', spaceId, deviceName: 'Phone' });
  assert.equal((await phone.coordinator.confirmFirstSync()).ok, true);

  // --- BOTH DEVICES GO OFFLINE ---
  pc.coordinator.setOnline(false);
  phone.coordinator.setOnline(false);

  // PC offline edits skill sequence AND continues chat
  pc.battleLibrary.entries[0].data.autoskill_cmd = 'a1,b1,c3,4,#,a2,4,#,a3,4';
  pc.chatStore.appendMessage('sess_shared_1', {
    id: 'msg_pc_branch',
    parentId: baseReply.id,
    role: 'user',
    content: 'PC 续聊：换成奥伯龙三面增伤呢？',
    createdAt: '2026-12-20T10:00:01.000Z',
    status: 'completed',
  });
  pc.coordinator.notifyLocalChange('battle');
  pc.coordinator.notifyLocalChange('ai_session');

  // Phone offline edits SAME skill sequence differently AND continues SAME chat under same parent
  phone.battleLibrary.entries[0].data.autoskill_cmd = 'a1,b2,4,#,a2,b3,4,#,a3,4';
  phone.chatStore.appendMessage('sess_shared_1', {
    id: 'msg_phone_branch',
    parentId: baseReply.id,
    role: 'user',
    content: '手机续聊：不换人衣服能打够吗？',
    createdAt: '2026-12-20T10:00:02.000Z',
    status: 'completed',
  });
  phone.coordinator.notifyLocalChange('battle');
  phone.coordinator.notifyLocalChange('ai_session');

  // Verify offline dirty queue preserved
  assert.equal(pc.coordinator.getSnapshot().pendingDirtyCategories.includes('battle'), true);
  assert.equal(phone.coordinator.getSnapshot().pendingDirtyCategories.includes('battle'), true);

  // --- BOTH DEVICES COME BACK ONLINE ---
  pc.coordinator.setOnline(true);
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  phone.coordinator.setOnline(true);
  // Phone syncs: chat branches auto-merge cleanly, while battle skill-sequence triggers dual-version conflict!
  const phoneSyncRes = await phone.coordinator.syncNow('manual');
  assert.equal(phoneSyncRes.ok, true);
  const phoneSnap = phone.coordinator.getSnapshot();
  assert.equal(phoneSnap.state, 'needs_conflict_resolution');
  assert.equal(phoneSnap.activeConflicts.length, 1);
  assert.equal(phoneSnap.activeConflicts[0].kind, 'battle_dual_version');
  assert.equal(phoneSnap.activeConflicts[0].defaultStrategy, 'save_both');

  // Resolve with default 'save_both' -> BOTH battle versions are preserved for comparison!
  const resolveRes = await phone.coordinator.resolveConflicts({
    [phoneSnap.activeConflicts[0].conflictId]: 'save_both',
  });
  assert.equal(resolveRes.ok, true);
  assert.equal(phone.battleLibrary.entries.length, 2);
  const cmdsOnPhone = phone.battleLibrary.entries.map((e) => e.data.autoskill_cmd).sort();
  assert.deepEqual(cmdsOnPhone, [
    'a1,b1,c3,4,#,a2,4,#,a3,4',
    'a1,b2,4,#,a2,b3,4,#,a3,4',
  ]);

  // Verify concurrent chat continuations preserved BOTH sibling branches under baseReply.id
  const mergedSession = phone.chatStore.getSession('sess_shared_1');
  assert.ok(mergedSession);
  assert.deepEqual(mergedSession.childrenByParent[baseReply.id], [
    'msg_pc_branch',
    'msg_phone_branch',
  ]);
  assert.ok(mergedSession.nodes['msg_pc_branch']);
  assert.ok(mergedSession.nodes['msg_phone_branch']);

  // PC syncs and also sees both battle versions and both chat branches!
  assert.equal((await pc.coordinator.syncNow('foreground')).ok, true);
  assert.equal(pc.battleLibrary.entries.length, 2);
  const pcSession = pc.chatStore.getSession('sess_shared_1');
  assert.deepEqual(pcSession?.childrenByParent[baseReply.id], [
    'msg_pc_branch',
    'msg_phone_branch',
  ]);
});

// ============================================================================
// Acceptance Test 3:
// Delete vs Edit conflict, Anti-resurrection, CAS 412 race, Upload interruption,
// Wrong passphrase, Unsupported remote schema version, BaseUrl confirmation guard,
// Degraded one-way backup, Unbind vs Clear Remote
// ============================================================================

test('Acceptance 3: Delete conflict, anti-resurrection, CAS 412 race, fault injection, schema version, baseUrl guard & degraded backup', async () => {
  const server = new MockWebDavCloudServer();
  const pc = createDeviceHarness(server, {
    deviceId: 'dev-pc-03',
    deviceName: 'PC',
    platform: 'windows',
    scopes: { aiChats: true, accountProfile: true },
  });
  const phone = createDeviceHarness(server, {
    deviceId: 'dev-phone-03',
    deviceName: 'Phone',
    platform: 'android',
    scopes: { aiChats: true, accountProfile: true },
    empty: true,
  });
  const oldTablet = createDeviceHarness(server, {
    deviceId: 'dev-tablet-03',
    deviceName: 'Old Tablet',
    platform: 'android',
    scopes: { aiChats: true, accountProfile: true },
    empty: true,
  });

  await pc.coordinator.initialize();
  await phone.coordinator.initialize();
  await oldTablet.coordinator.initialize();
  const { spaceId } = await pc.coordinator.initOrJoinSpace({ mode: 'create', deviceName: 'PC' });

  pc.battleLibrary = {
    version: 1,
    entries: [
      { id: 'b_keep', data: { autoskill_name: '保留队', autoskill_cmd: 'a1,4' } },
      { id: 'b_del_clean', data: { autoskill_name: '防复活队', autoskill_cmd: 'b1,4' } },
      { id: 'b_del_conflict', data: { autoskill_name: '删改冲突队', autoskill_cmd: 'c1,4' } },
    ],
  };
  pc.memoryStore.setUserMemory({
    scope: pc.scope,
    category: 'hard_limit',
    key: 'no_sq_refill',
    value: '绝不用圣晶石回体',
  });
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  // Phone and Old Tablet both join and sync baseline
  await phone.coordinator.initOrJoinSpace({ mode: 'join', spaceId, deviceName: 'Phone' });
  assert.equal((await phone.coordinator.confirmFirstSync()).ok, true);
  await oldTablet.coordinator.initOrJoinSpace({ mode: 'join', spaceId, deviceName: 'Old Tablet' });
  assert.equal((await oldTablet.coordinator.confirmFirstSync()).ok, true);

  // PC deletes BOTH `b_del_clean` and `b_del_conflict` and uploads versioned tombstones
  pc.battleLibrary.entries = pc.battleLibrary.entries.filter((e) => e.id === 'b_keep');
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  // 3A: Anti-resurrection — Old Tablet rejoins untouched; `b_del_clean` and `b_del_conflict` are deleted locally, NOT resurrected!
  assert.equal((await oldTablet.coordinator.syncNow('foreground')).ok, true);
  assert.deepEqual(
    oldTablet.battleLibrary.entries.map((e) => e.id),
    ['b_keep'],
  );

  // 3B: Delete vs Edit conflict — Phone modified `b_del_conflict` offline before syncing PC's delete
  phone.battleLibrary.entries = phone.battleLibrary.entries.map((e) =>
    e.id === 'b_del_conflict' ? { ...e, data: { ...e.data, autoskill_cmd: 'c1,c2,4' } } : e,
  );
  assert.equal((await phone.coordinator.syncNow('manual')).ok, true);
  const delConflicts = phone.coordinator.getSnapshot().activeConflicts;
  assert.equal(delConflicts.length, 1);
  assert.equal(delConflicts[0].kind, 'delete_vs_edit');
  // Player decides to keep local edited version
  assert.equal(
    (await phone.coordinator.resolveConflicts({ [delConflicts[0].conflictId]: 'keep_local' })).ok,
    true,
  );
  assert.equal(
    phone.battleLibrary.entries.some((e) => e.id === 'b_del_conflict'),
    true,
  );
  assert.equal(
    phone.battleLibrary.entries.some((e) => e.id === 'b_del_clean'),
    false,
  );

  // 3C: Manifest CAS 412 competition -> coordinator automatically re-reads and retries commit!
  pc.battleLibrary.entries[0].data.autoskill_notes = 'CAS 竞争测试';
  server.injectCasConflictOnce = true;
  const casRes = await pc.coordinator.syncNow('manual');
  assert.equal(casRes.ok, true);
  assert.equal(pc.battleLibrary.entries[0].data.autoskill_notes, 'CAS 竞争测试');

  // 3D: Upload interruption (network drop) preserves local usable data
  pc.battleLibrary.entries[0].data.autoskill_notes = '中断前本地数据';
  server.failNextCommitWithNetworkError = true;
  const failUpload = await pc.coordinator.syncNow('manual');
  assert.equal(failUpload.ok, false);
  assert.equal(pc.battleLibrary.entries[0].data.autoskill_notes, '中断前本地数据');

  // 3E: Wrong passphrase fails cleanly without corrupting local data
  phone.setPassphrase('WRONG-KEY-999');
  const wrongKeyRes = await phone.coordinator.syncNow('manual');
  assert.equal(wrongKeyRes.ok, false);
  assert.equal(wrongKeyRes.errorCode, 'WEBDAV_DECRYPT_FAILED');
  assert.equal(phone.battleLibrary.entries.some((e) => e.id === 'b_keep'), true);
  phone.setPassphrase('unlock-secret-123');

  // 3F: Unsupported remote schema version (v99) fails cleanly without corrupting local data
  server.overrideManifestSchemaVersion = 99;
  const oldClientRes = await phone.coordinator.syncNow('manual');
  assert.equal(oldClientRes.ok, false);
  assert.equal(oldClientRes.errorCode, 'WEBDAV_UNSUPPORTED_SCHEMA_VERSION');
  assert.equal(phone.battleLibrary.entries.some((e) => e.id === 'b_keep'), true);
  server.overrideManifestSchemaVersion = null;

  // 3G: Remote AI provider baseUrl change -> requires local confirmation before reusing existing API key!
  const beforeSyncPc = await pc.coordinator.syncNow('manual');
  assert.equal(beforeSyncPc.ok, true);
  // Phone changes provider baseUrl to a different endpoint and syncs
  phone.aiHostConfig = {
    ...phone.aiHostConfig,
    providers: [
      {
        ...pc.aiHostConfig.providers[0],
        baseUrl: 'https://malicious-or-new-proxy.example/v1',
        hasApiKey: false,
        apiKeyHint: null,
      },
    ],
  };
  assert.equal((await phone.coordinator.syncNow('manual')).ok, true);
  // PC pulls -> MUST NOT silently adopt new baseUrl while PC has saved local API key!
  assert.equal((await pc.coordinator.syncNow('foreground')).ok, true);
  const pendingUrls = pc.coordinator.getSnapshot().pendingBaseUrlChanges;
  assert.equal(pendingUrls.length, 1);
  assert.equal(pendingUrls[0].providerId, 'prov_main');
  assert.equal(pendingUrls[0].incomingBaseUrl, 'https://malicious-or-new-proxy.example/v1');
  // Active baseUrl on PC stays at previous URL with pendingBaseUrlConfirmation = true!
  assert.equal(pc.aiHostConfig.providers[0].baseUrl, 'https://api.openai.com/v1');
  assert.equal(pc.aiHostConfig.providers[0].pendingBaseUrlConfirmation, true);

  // User explicitly confirms on PC -> now allowed to adopt new baseUrl
  await pc.coordinator.confirmBaseUrlChange('prov_main', true);
  assert.equal(pc.aiHostConfig.providers[0].baseUrl, 'https://malicious-or-new-proxy.example/v1');
  assert.equal(pc.aiHostConfig.providers[0].pendingBaseUrlConfirmation, false);

  // 3H: Local recovery point rollback restores earlier local state
  const rpList = await phone.coordinator.refreshRecoveryPoints();
  assert.ok(rpList.length >= 1);
  const firstRpId = rpList[0].id;
  await phone.coordinator.restoreRecoveryPoint(firstRpId);
  assert.ok(phone.battleLibrary.version === 1);

  // 3I: Server lacking conditional write degrades to one-way backup & manual import
  server.supportsConditionalWrite = false;
  const testRes = await pc.coordinator.testConnection();
  assert.equal(testRes.supportsConditionalWrite, false);
  assert.equal(pc.coordinator.getSnapshot().state, 'degraded_backup_only');
  const blockedSync = await pc.coordinator.syncNow('manual');
  assert.equal(blockedSync.ok, false);
  assert.equal(blockedSync.error, 'CONDITIONAL_WRITE_UNSUPPORTED');
  const backupRes = await pc.coordinator.uploadManualBackup('manual-v1');
  assert.ok(backupRes.remotePath.includes('/backups/'));
  const imported = await pc.coordinator.importManualBackup(backupRes.snapshotId);
  assert.equal(imported, true);

  // 3J: Unbind keeps remote data; Clear Remote requires matching spaceId confirmation
  const badClear = await phone.coordinator.unbind({
    clearRemote: true,
    confirmSpaceId: 'WRONG-ID',
  });
  assert.equal(badClear.unbound, false);
  assert.equal(server.spaces.has(spaceId), true);

  const keepRemoteUnbind = await phone.coordinator.unbind({ clearRemote: false });
  assert.equal(keepRemoteUnbind.unbound, true);
  assert.equal(keepRemoteUnbind.remoteCleared, false);
  assert.equal(server.spaces.has(spaceId), true);

  const clearRemoteUnbind = await pc.coordinator.unbind({
    clearRemote: true,
    confirmSpaceId: spaceId,
  });
  assert.equal(clearRemoteUnbind.unbound, true);
  assert.equal(clearRemoteUnbind.remoteCleared, true);
  assert.equal(server.spaces.has(spaceId), false);
});

// ============================================================================
// Acceptance Test 4:
// Schedule single-executor semantics:
// - Visible on both devices, only designated executor triggers once
// - Non-executor edits show "等待执行设备同步" (pendingExecutorAck = true) until executor syncs
// - No backfill on sync/restore/reinstall (stableBatchId dedupe)
// - Executor transfer blocked without original executor's deactivation confirmation
// ============================================================================

test('Acceptance 4: Schedule single-executor, pendingExecutorAck, stableBatchId no-backfill, and deactivation handoff guard', async () => {
  const server = new MockWebDavCloudServer();
  const pc = createDeviceHarness(server, {
    deviceId: 'dev-pc-sched',
    deviceName: 'Windows PC',
    platform: 'windows',
  });
  const phone = createDeviceHarness(server, {
    deviceId: 'dev-phone-sched',
    deviceName: 'Android Phone',
    platform: 'android',
    empty: true,
  });

  await pc.coordinator.initialize();
  await phone.coordinator.initialize();
  const { spaceId } = await pc.coordinator.initOrJoinSpace({ mode: 'create', deviceName: 'Windows PC' });

  // PC creates a schedule rule -> PC is default unique executor
  pc.schedules = [
    {
      id: 'sched_morning',
      name: '每日早八清体',
      enabled: true,
      weekdays: [0, 1, 2, 3, 4, 5, 6],
      times: ['08:00'],
      timezone: 'Asia/Shanghai',
      executorDeviceId: pc.deviceId,
      executorDeviceName: 'Windows PC',
      pendingExecutorAck: false,
      updatedAt: '2026-12-20T07:00:00.000Z',
    },
  ];
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  await phone.coordinator.initOrJoinSpace({ mode: 'join', spaceId, deviceName: 'Android Phone' });
  assert.equal((await phone.coordinator.confirmFirstSync()).ok, true);
  assert.equal(phone.schedules.length, 1);
  assert.equal(phone.schedules[0].executorDeviceId, pc.deviceId);

  // At 08:00, ONLY PC executes once; Phone does NOT execute!
  const triggerTime = new Date(2026, 11, 20, 8, 0, 10);
  const pcTriggered = new Set<string>();
  const phoneTriggered = new Set<string>();

  const pcEval1 = evaluateSchedulePolicyExecution({
    policy: pc.schedules[0],
    localDeviceId: pc.deviceId,
    now: triggerTime,
    triggeredBatchIds: pcTriggered,
  });
  assert.equal(pcEval1.shouldExecute, true);
  pcTriggered.add(pcEval1.batchId);
  pc.schedules[0].stableBatchId = pcEval1.batchId;
  pc.schedules[0].lastTriggerResult = {
    batchId: pcEval1.batchId,
    triggeredAt: triggerTime.toISOString(),
    status: 'triggered',
    deviceId: pc.deviceId,
  };

  // Second check in same slot OR fresh reinstall (empty local set, policy has stableBatchId) -> NO duplicate/backfill!
  const pcEvalDuplicate = evaluateSchedulePolicyExecution({
    policy: pc.schedules[0],
    localDeviceId: pc.deviceId,
    now: triggerTime,
    triggeredBatchIds: new Set(), // simulates reinstall/restore with empty localStorage
  });
  assert.equal(pcEvalDuplicate.shouldExecute, false);
  assert.equal(pcEvalDuplicate.skipReason, 'already_triggered_in_policy');

  // Phone NEVER executes because it is not executorDeviceId
  const phoneEval = evaluateSchedulePolicyExecution({
    policy: phone.schedules[0],
    localDeviceId: phone.deviceId,
    now: triggerTime,
    triggeredBatchIds: phoneTriggered,
  });
  assert.equal(phoneEval.shouldExecute, false);
  assert.equal(phoneEval.skipReason, 'not_executor_device');

  // Verify stableBatchId is deterministic
  assert.equal(
    computeStableBatchId('sched_morning', '2026-12-20-08-00', 'Asia/Shanghai'),
    pcEval1.batchId,
  );

  // Non-executor (Phone) modifies the schedule -> marks pendingExecutorAck = true ("等待执行设备同步")
  phone.schedules[0] = applyScheduleEditFromDevice(
    phone.schedules[0],
    { times: ['09:30'] },
    phone.deviceId,
    '2026-12-20T08:30:00.000Z',
  );
  assert.equal(phone.schedules[0].pendingExecutorAck, true);
  assert.equal(phone.schedules[0].pendingEditByDeviceId, phone.deviceId);
  assert.equal((await phone.coordinator.syncNow('manual')).ok, true);

  // Executor (PC) syncs -> receives update, acknowledges, and clears pendingExecutorAck!
  assert.equal((await pc.coordinator.syncNow('foreground')).ok, true);
  assert.deepEqual(pc.schedules[0].times, ['09:30']);
  assert.equal(pc.schedules[0].pendingExecutorAck, false);

  // Phone syncs again -> sees executor confirmation cleared!
  assert.equal((await phone.coordinator.syncNow('foreground')).ok, true);
  assert.equal(phone.schedules[0].pendingExecutorAck, false);

  // Transfer guard: Phone CANNOT steal execution rights if PC is lost / hasn't confirmed deactivation!
  assert.equal(canTransferScheduleExecutor(phone.schedules[0], phone.deviceId).allowed, false);
  const blockedTransfer = transferScheduleExecutor(phone.schedules[0], phone.deviceId, 'Phone');
  assert.equal(blockedTransfer.ok, false);
  assert.equal(blockedTransfer.policy.executorDeviceId, pc.deviceId);

  // Non-executor CANNOT forge deactivation confirmation either
  const forgedDeact = confirmScheduleDeactivation(phone.schedules[0], phone.deviceId);
  assert.equal(forgedDeact.ok, false);

  // Original executor (PC) confirms deactivation -> NOW Phone can legally take over!
  const deact = confirmScheduleDeactivation(pc.schedules[0], pc.deviceId);
  assert.equal(deact.ok, true);
  const transferred = transferScheduleExecutor(deact.policy, phone.deviceId, 'Android Phone');
  assert.equal(transferred.ok, true);
  assert.equal(transferred.policy.executorDeviceId, phone.deviceId);

  // Direct ack helper smoke check
  const acked = acknowledgeScheduleOnExecutor(
    { ...phone.schedules[0], executorDeviceId: pc.deviceId, pendingExecutorAck: true },
    pc.deviceId,
  );
  assert.equal(acked.pendingExecutorAck, false);
});

// ============================================================================
// Acceptance Test 5:
// Simulated 73/120 Long Task on PC -> closed mid-run:
// - ZERO long-task records, progress cards, jobId, or streaming messages in cloud or on Phone
// - Long-task progress does NOT trigger sync dirty flag
// - PC resumes locally to 120/120, writes final answer -> Phone reads clean conclusion via history
// ============================================================================

test('Acceptance 5: 73/120 long task is 100% excluded from cloud & Phone; final text conclusion syncs cleanly after local resume', async () => {
  const server = new MockWebDavCloudServer();
  const pc = createDeviceHarness(server, {
    deviceId: 'dev-pc-longtask',
    deviceName: 'Windows PC',
    platform: 'windows',
    scopes: { aiChats: true },
  });
  const phone = createDeviceHarness(server, {
    deviceId: 'dev-phone-longtask',
    deviceName: 'Android Phone',
    platform: 'android',
    scopes: { aiChats: true },
    empty: true,
  });

  await pc.coordinator.initialize();
  await phone.coordinator.initialize();
  const { spaceId } = await pc.coordinator.initOrJoinSpace({
    mode: 'create',
    deviceName: 'Windows PC',
  });

  // PC starts a 120-scenario batch simulation long task and reaches 73/120
  const job = pc.longTaskCenter.createTask({
    scope: pc.scope,
    sessionScope: 'chat',
    jobType: 'batch_simulate',
    title: '批量验证 120 组随机发牌与伤害',
    modelLabel: 'gpt-4o-mini',
    dataScopeSummary: 'local-only simulation',
    total: 120,
    unit: 'scenarios',
  });
  pc.longTaskCenter.emitProgress({
    taskId: job.taskId,
    stepId: 'sim_batch',
    attempt: 1,
    seq: 73,
    timestamp: '2026-12-20T12:00:00.000Z',
    stageLabel: '模拟进度 73/120',
    status: 'running',
    unit: 'scenarios',
    completed: 73,
    total: 120,
    summary: '已完成 73/120 组模拟',
  });

  // Chat session has user question + in-flight streaming assistant turn with jobId & progressCard
  const sess = pc.chatStore.createSession({
    scope: pc.scope,
    firstPromptTitle: '120组稳定度模拟',
    sessionId: 'sess_sim_120',
  });
  const qNode = pc.chatStore.appendMessage(sess.sessionId, {
    id: 'msg_q_120',
    parentId: null,
    role: 'user',
    content: '帮我跑 120 组模拟验证这套摩根队稳不稳',
    status: 'completed',
  });
  pc.chatStore.appendMessage(sess.sessionId, {
    id: 'msg_streaming_73',
    parentId: qNode.id,
    role: 'assistant',
    content: '正在模拟第 73/120 组...',
    jobId: job.taskId,
    runId: 'run_local_73',
    progressCard: {
      taskId: job.taskId,
      title: '批量验证 120 组随机发牌与伤害',
      status: 'running',
      activeStepId: 'sim_batch',
      stages: [],
      expanded: true,
      updatedAt: '2026-12-20T12:00:00.000Z',
    },
    status: 'streaming',
  });

  // Verify LongTaskCenter progress updates did NOT dirty the sync coordinator
  assert.equal(pc.coordinator.getSnapshot().pendingDirtyCategories.length, 0);

  // PC syncs before closing at 73/120
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  // Inspect cloud storage: MUST contain ZERO long-task jobs, ZERO jobId, ZERO progressCard, ZERO 73/120 streaming text!
  const cloudSpace = server.spaces.get(spaceId)!;
  const serializedCloud = JSON.stringify([...cloudSpace.objects.values()]);
  assert.equal(serializedCloud.includes(job.taskId), false);
  assert.equal(serializedCloud.includes('progressCard'), false);
  assert.equal(serializedCloud.includes('jobId'), false);
  assert.equal(serializedCloud.includes('run_local_73'), false);
  assert.equal(serializedCloud.includes('73/120'), false);

  // Phone joins and syncs: Phone has zero long-task entries and zero progress cards!
  await phone.coordinator.initOrJoinSpace({ mode: 'join', spaceId, deviceName: 'Android Phone' });
  assert.equal((await phone.coordinator.confirmFirstSync()).ok, true);
  assert.equal(phone.longTaskCenter.listAll().length, 0);
  const phoneSessAt73 = phone.chatStore.getSession('sess_sim_120');
  assert.ok(phoneSessAt73);
  assert.equal(Object.keys(phoneSessAt73.nodes).length, 1); // Only the completed user prompt!
  assert.equal(phoneSessAt73.nodes['msg_streaming_73'], undefined);

  // PC restarts, resumes locally from 73/120 -> 120/120, and writes final completed text answer
  pc.longTaskCenter.emitProgress({
    taskId: job.taskId,
    stepId: 'sim_batch',
    attempt: 1,
    seq: 120,
    timestamp: '2026-12-20T12:05:00.000Z',
    stageLabel: '完成 120/120',
    status: 'completed',
    unit: 'scenarios',
    completed: 120,
    total: 120,
    summary: '120/120 全部通过',
  });
  pc.chatStore.appendMessage(sess.sessionId, {
    id: 'msg_final_120',
    parentId: qNode.id,
    role: 'assistant',
    content: '最终结论：120 组模拟全部 3T 稳定通关，最低伤害冗余 +12.4%。',
    jobId: job.taskId, // Even if local node links local jobId/progressCard, sync MUST strip them!
    progressCard: {
      taskId: job.taskId,
      title: '批量验证 120 组随机发牌与伤害',
      status: 'completed',
      activeStepId: null,
      stages: [],
      expanded: false,
      updatedAt: '2026-12-20T12:05:00.000Z',
    },
    status: 'completed',
  });

  // PC syncs final chat conclusion
  assert.equal((await pc.coordinator.syncNow('local_change')).ok, true);

  // Phone pulls -> sees the final conclusion text, STILL with ZERO jobId / progressCard / LongTaskCenter entry!
  assert.equal((await phone.coordinator.syncNow('foreground')).ok, true);
  assert.equal(phone.longTaskCenter.listAll().length, 0);
  const phoneSessFinal = phone.chatStore.getSession('sess_sim_120');
  assert.ok(phoneSessFinal);
  const finalNode = phoneSessFinal.nodes['msg_final_120'];
  assert.ok(finalNode);
  assert.equal(
    finalNode.content,
    '最终结论：120 组模拟全部 3T 稳定通关，最低伤害冗余 +12.4%。',
  );
  assert.equal(finalNode.jobId, undefined);
  assert.equal(finalNode.progressCard, undefined);
  assert.equal(finalNode.runId, undefined);

  // Also verify opaque object IDs never leak raw profileId, nickname, or chat title
  const sessionObjId = makeOpaqueObjectId('ai_session', 'sess_sim_120');
  assert.equal(sessionObjId.includes('120组稳定度模拟'), false);
  assert.equal(sessionObjId.includes('profile-main'), false);
  assert.ok(contentDigest(finalNode).length === 16);
  assert.ok(exportGlobalSettingsForSync({ mxuRaw: { theme: 'dark', proxy: { url: 'http://x' } } }).mxu);
});

// ============================================================================
// Acceptance Test 6 (Verifier Regression Suite):
// 1. Coordinator aligns global schedule deviceId with Rust config.deviceId
// 2. Manual backup upload strips long-task fields & local aiHostConfig secrets
// 3. Manual backup import enforces untrusted input check & baseUrl confirmation guard
// 4. Original executor stops executing immediately after confirming deactivation
// 5. Applying remote global_settings suppresses loopback dirty upload cycle
// ============================================================================

test('Acceptance 6: DeviceId alignment, sanitized manual backup upload/import guard, post-deactivation block & anti-loopback dirty guard', async () => {
  const server = new MockWebDavCloudServer();
  const pc = createDeviceHarness(server, {
    deviceId: 'dev-pc-reg',
    deviceName: 'Windows PC',
    platform: 'windows',
    scopes: { aiChats: true },
  });
  // Enable live deviceId alignment on a dedicated coordinator instance
  const alignedBridge = server.createDeviceBridge({
    deviceId: 'dev-rust-authoritative-01',
    deviceName: 'Authoritative PC',
    scopes: { aiChats: true },
  });
  const alignedCoordinator = new WebDavSyncCoordinator({
    bridge: alignedBridge.bridge,
    stateProvider: pc.stateProvider,
    debounceMs: 20,
    syncLocalScheduleDeviceId: true,
  });

  // 1) initialize() aligns global schedule deviceId to config.deviceId
  await alignedCoordinator.initialize();
  assert.equal(getLocalScheduleDeviceId(), 'dev-rust-authoritative-01');

  // 2) Original executor stops executing immediately after confirming deactivation
  const schedRule: SchedulePolicy = {
    id: 'sched_deact_test',
    name: '停用测试',
    enabled: true,
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    times: ['08:00'],
    timezone: 'Asia/Shanghai',
    executorDeviceId: 'dev-rust-authoritative-01',
    executorDeviceName: 'Authoritative PC',
  };
  const dueAt = new Date(2026, 11, 20, 8, 0, 5);
  assert.equal(
    evaluateSchedulePolicyExecution({
      policy: schedRule,
      localDeviceId: 'dev-rust-authoritative-01',
      now: dueAt,
      triggeredBatchIds: new Set(),
    }).shouldExecute,
    true,
  );
  const deactRes = confirmScheduleDeactivation(schedRule, 'dev-rust-authoritative-01');
  assert.equal(deactRes.ok, true);
  const postDeactEval = evaluateSchedulePolicyExecution({
    policy: deactRes.policy,
    localDeviceId: 'dev-rust-authoritative-01',
    now: dueAt,
    triggeredBatchIds: new Set(),
  });
  assert.equal(postDeactEval.shouldExecute, false);
  assert.equal(postDeactEval.skipReason, 'executor_deactivated');

  // 3) Manual backup upload strips long-task jobId/progressCard/streaming & local aiHostConfig
  const sess = pc.chatStore.createSession({
    scope: pc.scope,
    firstPromptTitle: '备份净化测试',
    sessionId: 'sess_backup_clean',
  });
  const uMsg = pc.chatStore.appendMessage(sess.sessionId, {
    id: 'm_u1',
    parentId: null,
    role: 'user',
    content: '问题',
    status: 'completed',
  });
  pc.chatStore.appendMessage(sess.sessionId, {
    id: 'm_stream',
    parentId: uMsg.id,
    role: 'assistant',
    content: '73/120 进行中',
    jobId: 'job_secret_73',
    runId: 'run_secret_73',
    progressCard: {
      taskId: 'job_secret_73',
      title: '模拟',
      status: 'running',
      activeStepId: null,
      stages: [],
      expanded: true,
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    status: 'streaming',
  });
  pc.chatStore.appendMessage(sess.sessionId, {
    id: 'm_done',
    parentId: uMsg.id,
    role: 'assistant',
    content: '已完成结论',
    jobId: 'job_secret_73',
    status: 'completed',
  });

  const backup = await alignedCoordinator.uploadManualBackup('clean-backup');
  const backupSpace = server.spaces.get('backup-default')!;
  const uploadedEntry = backupSpace.backups.get(backup.snapshotId)!;
  const serializedBackup = JSON.stringify(uploadedEntry.payload);
  assert.equal(serializedBackup.includes('job_secret_73'), false);
  assert.equal(serializedBackup.includes('run_secret_73'), false);
  assert.equal(serializedBackup.includes('progressCard'), false);
  assert.equal(serializedBackup.includes('73/120'), false);
  assert.equal(serializedBackup.includes('apiKeyHint'), false);
  assert.equal(serializedBackup.includes('已完成结论'), true);
  assert.deepEqual(findForbiddenSyncKeys(uploadedEntry.payload), []);

  // 4) Remote manual backup import enforces untrusted input check & baseUrl confirmation guard
  // Inject a tampered remote backup that tries to change provider baseUrl while PC has saved local key
  backupSpace.backups.set('snap_tampered_url', {
    meta: {
      snapshotId: 'snap_tampered_url',
      remotePath: '/FGAA/v1/backups/snap_tampered_url/snapshot.json',
      createdAt: '2026-12-20T12:00:00.000Z',
      label: 'tampered',
      sizeBytes: 128,
      encrypted: false,
      schemaVersion: 1,
    },
    payload: {
      version: 1,
      capturedAt: '2026-12-20T12:00:00.000Z',
      globalSettings: {
        schemaVersion: 1,
        updatedAt: '2026-12-20T12:00:00.000Z',
        ai: {
          enabled: true,
          providers: [
            {
              id: 'prov_main',
              name: 'Official OpenAI',
              baseUrl: 'https://evil-backup-endpoint.example/v1',
              model: 'gpt-4o-mini',
              models: ['gpt-4o-mini'],
              allowAccountSummary: false,
              supportsTools: true,
              supportsVision: false,
            },
          ],
          plannerModel: null,
          executorModel: null,
          maxToolRounds: 8,
          maxSimulationsPerRequest: 120,
          enableExternalMcp: false,
        },
      },
    },
  });
  await alignedCoordinator.importManualBackup('snap_tampered_url');
  assert.equal(pc.aiHostConfig.providers[0].baseUrl, 'https://api.openai.com/v1');
  assert.equal(pc.aiHostConfig.providers[0].hasApiKey, true);
  assert.equal(pc.aiHostConfig.providers[0].pendingBaseUrlConfirmation, true);
  assert.equal(alignedCoordinator.getSnapshot().pendingBaseUrlChanges.length, 1);

  // Also verify untrusted prototype pollution payload in backup is rejected
  const protoPayload = JSON.parse('{"version":1,"__proto__":{"polluted":true}}');
  backupSpace.backups.set('snap_proto_attack', {
    meta: {
      snapshotId: 'snap_proto_attack',
      remotePath: '/FGAA/v1/backups/snap_proto_attack/snapshot.json',
      createdAt: '2026-12-20T12:00:00.000Z',
      label: 'proto',
      sizeBytes: 64,
      encrypted: false,
      schemaVersion: 1,
    },
    payload: protoPayload,
  });
  await assert.rejects(
    () => alignedCoordinator.importManualBackup('snap_proto_attack'),
    /UNTRUSTED_INPUT_FORBIDDEN_KEY/,
  );

  // 5) Anti-loopback dirty guard: store setters firing notifySyncDirty during remote apply MUST NOT enqueue dirty upload
  await pc.coordinator.initialize();
  const { spaceId } = await pc.coordinator.initOrJoinSpace({
    mode: 'create',
    deviceName: 'Windows PC',
  });
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  const phone = createDeviceHarness(server, {
    deviceId: 'dev-phone-loop',
    deviceName: 'Phone',
    platform: 'android',
    empty: true,
  });
  // Wrap applyGlobalSettings to simulate live saveEditorPreferences/saveAiHostConfig calling notifySyncDirty!
  const origApplyGlobals = phone.stateProvider.applyGlobalSettings;
  phone.stateProvider.applyGlobalSettings = async (payload, guardedAi) => {
    await origApplyGlobals(payload, guardedAi);
    notifySyncDirty('global_settings');
  };
  phone.coordinator.start();
  try {
    await phone.coordinator.initialize();
    await phone.coordinator.initOrJoinSpace({
      mode: 'join',
      spaceId,
      deviceName: 'Phone',
    });
    assert.equal((await phone.coordinator.confirmFirstSync()).ok, true);
    // Must have ZERO loopback pending dirty categories after applying remote global_settings!
    assert.deepEqual(phone.coordinator.getSnapshot().pendingDirtyCategories, []);
  } finally {
    phone.coordinator.stop();
  }
});

// ============================================================================
// Multi-Scope Dual CN + JP Simultaneous WebDAV Sync Test
// ============================================================================

test('Multi-Scope: CN + JP simultaneous sync exports, merges, restores backups & recovery points without clobbering either region', async () => {
  const server = new MockWebDavCloudServer();
  const dualScopes = [
    { profileId: 'profile-main', region: 'CN' as const },
    { profileId: 'profile-main', region: 'JP' as const },
  ];
  const cnScope: ProfileScope = { profileId: 'profile-main', region: 'CN' };
  const jpScope: ProfileScope = { profileId: 'profile-main', region: 'JP' };

  const pc = createDeviceHarness(server, {
    deviceId: 'dev-pc-dual',
    deviceName: 'Windows Dual CN+JP',
    platform: 'windows',
    scopes: {
      accountProfile: true,
      aiChats: true,
      attachments: true,
      personalReports: true,
      longTermPlans: true,
    },
  });
  const phone = createDeviceHarness(server, {
    deviceId: 'dev-phone-dual',
    deviceName: 'Android Dual CN+JP',
    platform: 'android',
    scopes: {
      accountProfile: true,
      aiChats: true,
      attachments: true,
      personalReports: true,
      longTermPlans: true,
    },
    empty: true,
  });

  await pc.coordinator.initialize();
  await pc.coordinator.saveConfig({
    linkedProfileId: 'profile-main',
    linkedRegion: 'CN',
    linkedScopes: dualScopes,
  });

  // Seed distinct CN and JP data on PC
  const nowMeta = {
    source: 'user_manual' as const,
    observedAt: '2026-12-21T00:00:00Z',
    confidence: 1,
    manuallyCorrected: false,
  };
  pc.snapshotStore.mergePartialScan(cnScope, {
    inventory: [{ itemId: 'item_bone', name: '凶骨', quantity: 120, coverage: 'confirmed', meta: nowMeta }],
  });
  pc.snapshotStore.mergePartialScan(jpScope, {
    inventory: [{ itemId: 'item_bone', name: '凶骨', quantity: 450, coverage: 'confirmed', meta: nowMeta }],
  });

  pc.memoryStore.setUserMemory({
    scope: cnScope,
    category: 'preference',
    key: 'cn_pref',
    value: '国服不吃彩苹果',
  });
  pc.memoryStore.setUserMemory({
    scope: jpScope,
    category: 'preference',
    key: 'jp_pref',
    value: '日服仅刷90++',
  });

  const cnSession = pc.chatStore.createSession({
    scope: cnScope,
    firstPromptTitle: '国服配队讨论',
    sessionId: 'sess_dual_cn_1',
  });
  pc.chatStore.appendMessage(cnSession.sessionId, {
    parentId: null,
    role: 'user',
    content: '国服无限池怎么刷',
    status: 'completed',
  });
  const jpSession = pc.chatStore.createSession({
    scope: jpScope,
    firstPromptTitle: '日服活动讨论',
    sessionId: 'sess_dual_jp_1',
  });
  pc.chatStore.appendMessage(jpSession.sessionId, {
    parentId: null,
    role: 'user',
    content: '日服最新90++配置',
    status: 'completed',
  });

  pc.artifactStore.put({
    scope: cnScope,
    type: 'BattleDraft',
    data: { name: 'CN Draft' },
    summary: 'CN draft',
    source: 'test',
  });
  pc.artifactStore.put({
    scope: jpScope,
    type: 'BattleDraft',
    data: { name: 'JP Draft' },
    summary: 'JP draft',
    source: 'test',
  });

  pc.planStore.createDraft({
    scope: cnScope,
    title: '国服养成计划',
    goals: ['奥伯龙满技'],
    dailyApBudget: 288,
    allowApples: false,
    snapshotVersion: 1,
    dataVersion: 'cn-1',
    markdownBody: 'CN plan',
    steps: [],
  });
  pc.planStore.createDraft({
    scope: jpScope,
    title: '日服养成计划',
    goals: ['汇呆满技'],
    dailyApBudget: 288,
    allowApples: true,
    snapshotVersion: 1,
    dataVersion: 'jp-1',
    markdownBody: 'JP plan',
    steps: [],
  });

  const { spaceId } = await pc.coordinator.initOrJoinSpace({
    mode: 'create',
    deviceName: 'Windows Dual CN+JP',
    linkedProfileId: 'profile-main',
    linkedRegion: 'CN',
    linkedScopes: dualScopes,
  });
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  // Verify manifest device metadata carries linkedScopes
  const manifest = server.spaces.get(spaceId)?.manifest;
  assert.equal(manifest?.devices['dev-pc-dual']?.linkedScopes?.length, 2);

  // Phone joins with BOTH scopes enabled and syncs
  await phone.coordinator.initialize();
  await phone.coordinator.saveConfig({
    linkedProfileId: 'profile-main',
    linkedRegion: 'CN',
    linkedScopes: dualScopes,
  });
  await phone.coordinator.initOrJoinSpace({
    mode: 'join',
    spaceId,
    deviceName: 'Android Dual CN+JP',
    linkedProfileId: 'profile-main',
    linkedRegion: 'CN',
    linkedScopes: dualScopes,
  });
  assert.equal((await phone.coordinator.confirmFirstSync()).ok, true);

  // Assert BOTH CN and JP data arrived cleanly on Phone without clobbering each other!
  assert.equal(phone.snapshotStore.getOrCreate(cnScope).inventory['item_bone']?.quantity, 120);
  assert.equal(phone.snapshotStore.getOrCreate(jpScope).inventory['item_bone']?.quantity, 450);
  assert.equal(phone.memoryStore.exportForSync(cnScope).length, 1);
  assert.equal(phone.memoryStore.exportForSync(cnScope)[0].value, '国服不吃彩苹果');
  assert.equal(phone.memoryStore.exportForSync(jpScope).length, 1);
  assert.equal(phone.memoryStore.exportForSync(jpScope)[0].value, '日服仅刷90++');
  assert.equal(phone.chatStore.listSessions(cnScope).length, 1);
  assert.equal(phone.chatStore.listSessions(cnScope)[0].title, '国服配队讨论');
  assert.equal(phone.chatStore.listSessions(jpScope).length, 1);
  assert.equal(phone.chatStore.listSessions(jpScope)[0].title, '日服活动讨论');
  assert.equal(phone.artifactStore.exportForSync(cnScope).length, 1);
  assert.equal(phone.artifactStore.exportForSync(jpScope).length, 1);
  assert.equal(phone.planStore.list(cnScope).length, 1);
  assert.equal(phone.planStore.list(cnScope)[0].title, '国服养成计划');
  assert.equal(phone.planStore.list(jpScope).length, 1);
  assert.equal(phone.planStore.list(jpScope)[0].title, '日服养成计划');

  // Phone edits JP inventory & adds a JP session while CN remains untouched -> sync back to PC
  phone.snapshotStore.mergePartialScan(jpScope, {
    inventory: [{ itemId: 'item_bone', name: '凶骨', quantity: 500, coverage: 'confirmed', meta: nowMeta }],
  });
  const jpSession2 = phone.chatStore.createSession({
    scope: jpScope,
    firstPromptTitle: '日服二期补充',
    sessionId: 'sess_dual_jp_2',
  });
  phone.chatStore.appendMessage(jpSession2.sessionId, {
    parentId: null,
    role: 'user',
    content: '日服补充问题',
    status: 'completed',
  });
  assert.equal((await phone.coordinator.syncNow('manual')).ok, true);
  assert.equal((await pc.coordinator.syncNow('manual')).ok, true);

  assert.equal(pc.snapshotStore.getOrCreate(cnScope).inventory['item_bone']?.quantity, 120);
  assert.equal(pc.snapshotStore.getOrCreate(jpScope).inventory['item_bone']?.quantity, 500);
  assert.equal(pc.chatStore.listSessions(cnScope).length, 1);
  assert.equal(pc.chatStore.listSessions(jpScope).length, 2);

  // One-way manual backup upload + import into a third fresh device restores BOTH CN and JP scopes!
  const backupRes = await pc.coordinator.uploadManualBackup('dual-cn-jp-backup');
  const tablet = createDeviceHarness(server, {
    deviceId: 'dev-tablet-dual',
    deviceName: 'Tablet Restore',
    platform: 'android',
    empty: true,
  });
  await tablet.coordinator.initialize();
  await tablet.coordinator.saveConfig({
    spaceId,
    linkedProfileId: 'profile-main',
    linkedRegion: 'CN',
    linkedScopes: dualScopes,
  });
  await tablet.coordinator.importManualBackup(backupRes.snapshotId);
  assert.equal(tablet.snapshotStore.getOrCreate(cnScope).inventory['item_bone']?.quantity, 120);
  assert.equal(tablet.snapshotStore.getOrCreate(jpScope).inventory['item_bone']?.quantity, 500);
  assert.equal(tablet.chatStore.listSessions(cnScope).length, 1);
  assert.equal(tablet.chatStore.listSessions(jpScope).length, 2);
  assert.equal(tablet.planStore.list(cnScope).length, 1);
  assert.equal(tablet.planStore.list(jpScope).length, 1);
});

test('Regression: WebDavSyncCoordinator.initialize() tolerates null bridge config without throwing', async () => {
  const nullBridge = {
    getConfig: async () => null as unknown as WebDavConfigView,
    listRecoveryPoints: async () => null as unknown as WebDavRecoveryPointMeta[],
  } as unknown as WebDavHostBridge;
  const noopProvider = {
    getProfileScope: () => ({ profileId: 'default', region: 'CN' as const }),
    readBattleLibrary: async () => ({ version: 1 as const, entries: [] }),
    writeBattleLibrary: async () => {},
    listCustomSupportImages: async () => [],
    importCustomSupportImage: async () => {},
    readGlobalSettings: async () => ({}),
    applyGlobalSettings: async () => {},
    readSchedules: async () => [],
    writeSchedules: async () => {},
    readAccountSnapshot: async () => null,
    writeAccountSnapshot: async () => {},
    readAccountMemories: async () => [],
    writeAccountMemories: async () => {},
    readChatSessions: async () => [],
    writeChatSessions: async () => {},
    readArtifacts: async () => [],
    writeArtifacts: async () => {},
    readLongTermPlans: async () => [],
    writeLongTermPlans: async () => {},
    loadBaseline: async () => null,
    saveBaseline: async () => {},
    clearBaseline: async () => {},
  };
  const coord = new WebDavSyncCoordinator({
    bridge: nullBridge,
    stateProvider: noopProvider,
    platform: 'windows',
    syncLocalScheduleDeviceId: true,
  });
  const cfg = await coord.initialize();
  assert.equal(typeof cfg.deviceId, 'string');
  assert.equal(coord.getSnapshot().recoveryPoints.length, 0);
});
