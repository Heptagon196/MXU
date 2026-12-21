import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '../../utils/paths';
import {
  DEFAULT_WEBDAV_SYNC_SCOPES,
  type SaveWebDavConfigInput,
  type WebDavBackupSnapshotMeta,
  type WebDavConfigView,
  type WebDavConnectionTestResult,
  type WebDavCreateRecoveryPointInput,
  type WebDavDownloadBackupSnapshotResult,
  type WebDavFetchManifestResult,
  type WebDavInitOrJoinSpaceInput,
  type WebDavInitOrJoinSpaceResult,
  type WebDavPullStagingBundleInput,
  type WebDavPullStagingBundleResult,
  type WebDavPutObjectsAndCommitInput,
  type WebDavPutObjectsAndCommitResult,
  type WebDavRecoveryPointMeta,
  type WebDavRestoreRecoveryPointResult,
  type WebDavTestConnectionInput,
  type WebDavUnbindInput,
  type WebDavUnbindResult,
  type WebDavUploadBackupSnapshotInput,
  type WebDavUploadBackupSnapshotResult,
} from './types';

/**
 * Host IPC bridge matching all 14 `webdav_*` commands registered in
 * `upstream/mxu/src-tauri/src/webdav/commands.rs`.
 */
export interface WebDavHostBridge {
  getConfig(): Promise<WebDavConfigView>;
  saveConfig(input: SaveWebDavConfigInput): Promise<WebDavConfigView>;
  testConnection(input?: WebDavTestConnectionInput | null): Promise<WebDavConnectionTestResult>;
  initOrJoinSpace(input: WebDavInitOrJoinSpaceInput): Promise<WebDavInitOrJoinSpaceResult>;
  fetchRemoteManifest(spaceId?: string | null): Promise<WebDavFetchManifestResult>;
  putObjectsAndCommit(
    input: WebDavPutObjectsAndCommitInput,
  ): Promise<WebDavPutObjectsAndCommitResult>;
  pullStagingBundle(input: WebDavPullStagingBundleInput): Promise<WebDavPullStagingBundleResult>;
  listRecoveryPoints(): Promise<WebDavRecoveryPointMeta[]>;
  createRecoveryPoint(
    input: WebDavCreateRecoveryPointInput,
  ): Promise<WebDavRecoveryPointMeta>;
  restoreRecoveryPoint(pointId: string): Promise<WebDavRestoreRecoveryPointResult>;
  unbind(input: WebDavUnbindInput): Promise<WebDavUnbindResult>;
  uploadBackupSnapshot(
    input: WebDavUploadBackupSnapshotInput,
  ): Promise<WebDavUploadBackupSnapshotResult>;
  listBackupSnapshots(): Promise<WebDavBackupSnapshotMeta[]>;
  downloadBackupSnapshot(snapshotId: string): Promise<WebDavDownloadBackupSnapshotResult>;
}

export function createDefaultWebDavConfigView(deviceId = 'local-device'): WebDavConfigView {
  return {
    version: 1,
    enabled: false,
    paused: false,
    baseUrl: '',
    username: '',
    remoteDir: '/FGAA',
    spaceId: null,
    deviceId,
    deviceName: typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)
      ? 'Android Device'
      : 'Windows PC',
    linkedProfileId: 'default',
    linkedRegion: 'CN',
    wifiOnlyAttachments: true,
    scopes: { ...DEFAULT_WEBDAV_SYNC_SCOPES },
    supportsConditionalWrite: null,
    lastSyncedAt: null,
    lastRemoteEtag: null,
    hasPassword: false,
    passwordHint: null,
    hasPassphrase: false,
    passphraseHint: null,
    credentialBackend: 'none',
  };
}

let browserFallbackConfig: WebDavConfigView = createDefaultWebDavConfigView();

function createBrowserFallbackBridge(): WebDavHostBridge {
  const hostRequiredError = 'WebDAV 同步需要桌面或 Android 原生宿主环境（凭据不保存在浏览器中）';
  return {
    async getConfig() {
      return structuredClone(browserFallbackConfig);
    },
    async saveConfig(input) {
      browserFallbackConfig = {
        ...browserFallbackConfig,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.paused !== undefined ? { paused: input.paused } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.remoteDir !== undefined ? { remoteDir: input.remoteDir } : {}),
        ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
        ...(input.deviceName !== undefined ? { deviceName: input.deviceName } : {}),
        ...(input.linkedProfileId !== undefined
          ? { linkedProfileId: input.linkedProfileId }
          : {}),
        ...(input.linkedRegion !== undefined ? { linkedRegion: input.linkedRegion } : {}),
        ...(input.wifiOnlyAttachments !== undefined
          ? { wifiOnlyAttachments: input.wifiOnlyAttachments }
          : {}),
        ...(input.scopes ? { scopes: { ...browserFallbackConfig.scopes, ...input.scopes } } : {}),
        ...(input.supportsConditionalWrite !== undefined
          ? { supportsConditionalWrite: input.supportsConditionalWrite }
          : {}),
        ...(input.lastSyncedAt !== undefined ? { lastSyncedAt: input.lastSyncedAt } : {}),
        ...(input.lastRemoteEtag !== undefined ? { lastRemoteEtag: input.lastRemoteEtag } : {}),
        ...(input.clearPassword ? { hasPassword: false, passwordHint: null } : {}),
        ...(input.password ? { hasPassword: true, passwordHint: '****' } : {}),
        ...(input.clearPassphrase ? { hasPassphrase: false, passphraseHint: null } : {}),
        ...(input.passphrase ? { hasPassphrase: true, passphraseHint: '****' } : {}),
      };
      return structuredClone(browserFallbackConfig);
    },
    async testConnection() {
      return {
        ok: false,
        supportsConditionalWrite: false,
        canRead: false,
        canWrite: false,
        canCleanup: false,
        degradedReason: hostRequiredError,
        spaces: [],
        error: hostRequiredError,
      };
    },
    async initOrJoinSpace() {
      throw new Error(hostRequiredError);
    },
    async fetchRemoteManifest() {
      return {
        exists: false,
        compatible: false,
        schemaVersion: null,
        supportedSchemaVersion: 1,
        etag: null,
        strongEtag: false,
        manifest: null,
        error: hostRequiredError,
      };
    },
    async putObjectsAndCommit() {
      return {
        committed: false,
        newEtag: null,
        conflict: false,
        conflictRemoteManifest: null,
        conflictRemoteEtag: null,
        uploadedObjects: [],
        uploadedBlobs: [],
        error: hostRequiredError,
      };
    },
    async pullStagingBundle() {
      return {
        ok: false,
        etag: null,
        manifest: null,
        objects: [],
        blobs: [],
        deferredBlobs: [],
        missingOptionalBlobs: [],
        missingRequiredBlobs: [],
        errorCode: 'WEBDAV_NETWORK_ERROR',
        error: hostRequiredError,
      };
    },
    async listRecoveryPoints() {
      return [];
    },
    async createRecoveryPoint() {
      throw new Error(hostRequiredError);
    },
    async restoreRecoveryPoint() {
      throw new Error(hostRequiredError);
    },
    async unbind() {
      browserFallbackConfig = createDefaultWebDavConfigView(browserFallbackConfig.deviceId);
      return { unbound: true, remoteCleared: false, error: null };
    },
    async uploadBackupSnapshot() {
      throw new Error(hostRequiredError);
    },
    async listBackupSnapshots() {
      return [];
    },
    async downloadBackupSnapshot() {
      throw new Error(hostRequiredError);
    },
  };
}

export function createTauriWebDavHostBridge(): WebDavHostBridge {
  return {
    async getConfig() {
      return invoke<WebDavConfigView>('webdav_get_config');
    },
    async saveConfig(input) {
      return invoke<WebDavConfigView>('webdav_save_config', { input });
    },
    async testConnection(input) {
      return invoke<WebDavConnectionTestResult>('webdav_test_connection', {
        input: input ?? null,
      });
    },
    async initOrJoinSpace(input) {
      return invoke<WebDavInitOrJoinSpaceResult>('webdav_init_or_join_space', { input });
    },
    async fetchRemoteManifest(spaceId) {
      return invoke<WebDavFetchManifestResult>('webdav_fetch_remote_manifest', {
        spaceId: spaceId ?? null,
      });
    },
    async putObjectsAndCommit(input) {
      return invoke<WebDavPutObjectsAndCommitResult>('webdav_put_objects_and_commit', { input });
    },
    async pullStagingBundle(input) {
      return invoke<WebDavPullStagingBundleResult>('webdav_pull_staging_bundle', { input });
    },
    async listRecoveryPoints() {
      return invoke<WebDavRecoveryPointMeta[]>('webdav_list_recovery_points');
    },
    async createRecoveryPoint(input) {
      return invoke<WebDavRecoveryPointMeta>('webdav_create_recovery_point', { input });
    },
    async restoreRecoveryPoint(pointId) {
      return invoke<WebDavRestoreRecoveryPointResult>('webdav_restore_recovery_point', {
        pointId,
      });
    },
    async unbind(input) {
      return invoke<WebDavUnbindResult>('webdav_unbind', { input });
    },
    async uploadBackupSnapshot(input) {
      return invoke<WebDavUploadBackupSnapshotResult>('webdav_upload_backup_snapshot', { input });
    },
    async listBackupSnapshots() {
      return invoke<WebDavBackupSnapshotMeta[]>('webdav_list_backup_snapshots');
    },
    async downloadBackupSnapshot(snapshotId) {
      return invoke<WebDavDownloadBackupSnapshotResult>('webdav_download_backup_snapshot', {
        snapshotId,
      });
    },
  };
}

let activeBridge: WebDavHostBridge | null = null;

export function getWebDavHostBridge(): WebDavHostBridge {
  if (activeBridge) return activeBridge;
  activeBridge = isTauri() ? createTauriWebDavHostBridge() : createBrowserFallbackBridge();
  return activeBridge;
}

export function setWebDavHostBridge(bridge: WebDavHostBridge | null): void {
  activeBridge = bridge;
}
