import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTauri } from '@/utils/paths';
import type { UgcPublishResult } from '../ugc/types';
import {
  createEmptyNavigationCatalogSnapshot,
  type NavAuthoringCalibrateResult,
  type NavAuthoringCaptureFrameResult,
  type NavAuthoringDraft,
  type NavAuthoringExportResult,
  type NavAuthoringFrame,
  type NavAuthoringProjectDetail,
  type NavAuthoringProjectSummary,
  type NavAuthoringReplayResult,
  type NavAuthoringSanitizedExportResult,
  type NavAuthoringSanitizedFrameView,
  type NavAuthoringSeedResult,
  type NavCollectionIndex,
  type NavCollectionInspectResult,
  type NavCollectionSubscriptionRecord,
  type NavCollectionUpdateCheckResult,
  type NavPackInstallResult,
  type NavPackPreviewResult,
  type NavPackSummary,
  type NavRegion,
  type NavigationCatalogSnapshot,
} from './types';

export const NAVIGATION_CATALOG_UPDATED_EVENT = 'navigation-catalog-updated';

export interface NavAuthoringCreateProjectParams {
  name: string;
  region: NavRegion;
  entryMode?: 'current_party' | 'chapter_batch';
  questKey?: string | null;
  warId?: number | null;
  eventId?: string | null;
}

export interface NavAuthoringSeedParams {
  region: NavRegion | string;
  warId?: number | null;
  eventId?: string | null;
  questKey?: string | null;
  allowAtlasOnline?: boolean;
}

export interface NavAuthoringImportFramesParams {
  projectId: string;
  filePaths: string[];
  sceneHints?: string[];
}

export interface NavAuthoringCaptureSessionFrameParams {
  projectId: string;
  instanceId: string;
  sceneHint?: string | null;
  authorized: boolean;
}

export interface NavAuthoringCalibrateParams {
  projectId: string;
  region?: NavRegion | string;
  target: {
    questKey: string;
    questId?: number;
    phase?: number;
    spotName?: string | null;
    questTitle?: string | null;
    baseAp?: number | null;
    halfApAllowed?: boolean;
  };
  frames?: NavAuthoringFrame[];
  existingDraft?: NavAuthoringDraft | null;
  fitMapGeometry?: boolean;
}

export interface NavAuthoringReplayParams {
  projectId: string;
  questKey: string;
  holdoutCases?: Array<Record<string, unknown>>;
}

export interface NavAuthoringExportParams {
  projectId: string;
  selectedQuestKeys: string[];
  packId: string;
  packVersion: string;
  displayName: string;
  author?: string | null;
  allowPartialStarts?: boolean;
  stripPrivacyRegions?: boolean;
}

export interface UgcNavPackPublishFileParams {
  sourceId: string;
  title: string;
  introduction: string;
  filePath: string;
  tags?: string[];
}

export interface NavigationPackBridgeAdapter {
  // Catalog & pack management
  getCatalog(): Promise<NavigationCatalogSnapshot>;
  listPacks(): Promise<NavPackSummary[]>;
  previewFile(filePath: string): Promise<NavPackPreviewResult>;
  installFile(filePath: string, enableAfterInstall?: boolean): Promise<NavPackInstallResult>;
  setPackEnabled(packId: string, sha256: string, enabled: boolean): Promise<NavigationCatalogSnapshot>;
  removePack(packId: string, sha256: string): Promise<NavigationCatalogSnapshot>;
  selectSource(questKey: string, packId: string | null): Promise<NavigationCatalogSnapshot>;
  rollback(): Promise<NavigationCatalogSnapshot>;

  // Authoring host services (1:1 with host-rust Tauri commands)
  listAuthoringProjects(): Promise<NavAuthoringProjectSummary[]>;
  createAuthoringProject(params: NavAuthoringCreateProjectParams): Promise<NavAuthoringProjectDetail>;
  getAuthoringProject(projectId: string): Promise<NavAuthoringProjectDetail>;
  deleteAuthoringProject(projectId: string): Promise<boolean>;
  authoringSeed(params: NavAuthoringSeedParams): Promise<NavAuthoringSeedResult>;
  authoringImportFrames(params: NavAuthoringImportFramesParams): Promise<NavAuthoringProjectDetail>;
  authoringCaptureSessionFrame(
    params: NavAuthoringCaptureSessionFrameParams,
  ): Promise<NavAuthoringCaptureFrameResult>;
  authoringInspectProjectFrame(
    projectId: string,
    frameId: string,
  ): Promise<NavAuthoringSanitizedFrameView>;
  authoringCalibrate(params: NavAuthoringCalibrateParams): Promise<NavAuthoringCalibrateResult>;
  authoringReplay(params: NavAuthoringReplayParams): Promise<NavAuthoringReplayResult>;
  authoringExport(params: NavAuthoringExportParams): Promise<NavAuthoringExportResult>;
  authoringExportSanitizedProject(
    projectId: string,
    outputPath?: string | null,
  ): Promise<NavAuthoringSanitizedExportResult>;

  // UGC Navigation Pack & Collection commands
  installFromDiscussion(
    sourceId: string,
    discussionNumber: number,
    discussionId?: string | null,
  ): Promise<NavPackInstallResult>;
  publishPackFile(params: UgcNavPackPublishFileParams): Promise<UgcPublishResult>;
  inspectNavCollection(repoUrl: string): Promise<NavCollectionInspectResult>;
  installFromNavCollection(repoUrl: string, packId: string): Promise<NavPackInstallResult>;
  subscribeNavCollection(repoUrl: string, name?: string | null): Promise<NavCollectionSubscriptionRecord>;
  listNavCollections(): Promise<NavCollectionSubscriptionRecord[]>;
  checkNavCollectionUpdates(subscriptionId?: string | null): Promise<NavCollectionUpdateCheckResult[]>;
  unsubscribeNavCollection(subscriptionId: string): Promise<boolean>;

  // Event subscription
  listenCatalogUpdated(callback: (snapshot: NavigationCatalogSnapshot) => void): Promise<() => void>;
}

const HOST_REQUIRED_ERROR =
  'NAV_PACK_HOST_REQUIRED: This navigation pack operation requires the Tauri desktop or Android host.';

function normalizeInspectResult(
  repoUrl: string,
  raw: NavCollectionInspectResult | NavCollectionIndex,
): NavCollectionInspectResult {
  if ('index' in raw && raw.index) {
    return raw;
  }
  const index = raw as NavCollectionIndex;
  return {
    repoRef: {
      owner: '',
      repo: '',
      ref: null,
      subpath: '',
      canonicalUrl: index.repoUrl || repoUrl,
    },
    resolvedRef: 'main',
    commitSha: index.commitSha || '',
    etag: null,
    index,
  };
}

function normalizeCaptureResult(
  raw: NavAuthoringCaptureFrameResult | NavAuthoringFrame,
): NavAuthoringCaptureFrameResult {
  if ('frame' in raw && raw.frame) {
    return raw;
  }
  return { frame: raw as NavAuthoringFrame };
}

function createTauriNavigationPackAdapter(): NavigationPackBridgeAdapter {
  const requireHost = (op: string): never => {
    throw new Error(`${HOST_REQUIRED_ERROR} (${op})`);
  };

  return {
    async getCatalog() {
      if (!isTauri()) return createEmptyNavigationCatalogSnapshot();
      return invoke<NavigationCatalogSnapshot>('nav_catalog_get');
    },
    async listPacks() {
      if (!isTauri()) return [];
      return invoke<NavPackSummary[]>('nav_pack_list');
    },
    async previewFile(filePath) {
      if (!isTauri()) return requireHost('nav_pack_preview_file');
      return invoke<NavPackPreviewResult>('nav_pack_preview_file', { filePath });
    },
    async installFile(filePath, enableAfterInstall = true) {
      if (!isTauri()) return requireHost('nav_pack_install_file');
      return invoke<NavPackInstallResult>('nav_pack_install_file', {
        filePath,
        enableAfterInstall,
      });
    },
    async setPackEnabled(packId, sha256, enabled) {
      if (!isTauri()) return requireHost('nav_pack_set_enabled');
      return invoke<NavigationCatalogSnapshot>('nav_pack_set_enabled', {
        packId,
        sha256,
        enabled,
      });
    },
    async removePack(packId, sha256) {
      if (!isTauri()) return requireHost('nav_pack_remove');
      return invoke<NavigationCatalogSnapshot>('nav_pack_remove', {
        packId,
        sha256,
      });
    },
    async selectSource(questKey, packId) {
      if (!isTauri()) return requireHost('nav_pack_select_source');
      return invoke<NavigationCatalogSnapshot>('nav_pack_select_source', {
        questKey,
        packId,
      });
    },
    async rollback() {
      if (!isTauri()) return requireHost('nav_pack_rollback');
      return invoke<NavigationCatalogSnapshot>('nav_pack_rollback');
    },

    // Authoring
    async listAuthoringProjects() {
      if (!isTauri()) return [];
      return invoke<NavAuthoringProjectSummary[]>('nav_authoring_list_projects');
    },
    async createAuthoringProject(params) {
      if (!isTauri()) return requireHost('nav_authoring_create_project');
      return invoke<NavAuthoringProjectDetail>('nav_authoring_create_project', {
        name: params.name,
        region: params.region,
        ...(params.questKey ? { questKey: params.questKey } : {}),
      });
    },
    async getAuthoringProject(projectId) {
      if (!isTauri()) return requireHost('nav_authoring_get_project');
      return invoke<NavAuthoringProjectDetail>('nav_authoring_get_project', { projectId });
    },
    async deleteAuthoringProject(projectId) {
      if (!isTauri()) return requireHost('nav_authoring_delete_project');
      return invoke<boolean>('nav_authoring_delete_project', { projectId });
    },
    async authoringSeed(params) {
      if (!isTauri()) return requireHost('nav_authoring_seed');
      return invoke<NavAuthoringSeedResult>('nav_authoring_seed', {
        region: params.region,
        ...(params.warId != null ? { warId: params.warId } : {}),
        ...(params.eventId ? { eventId: params.eventId } : {}),
        ...(params.questKey ? { questKey: params.questKey } : {}),
        ...(params.allowAtlasOnline !== undefined
          ? { allowAtlasOnline: params.allowAtlasOnline }
          : {}),
      });
    },
    async authoringImportFrames(params) {
      if (!isTauri()) return requireHost('nav_authoring_import_frames');
      return invoke<NavAuthoringProjectDetail>('nav_authoring_import_frames', {
        projectId: params.projectId,
        filePaths: params.filePaths,
        ...(params.sceneHints ? { sceneHints: params.sceneHints } : {}),
      });
    },
    async authoringCaptureSessionFrame(params) {
      if (!isTauri()) return requireHost('nav_authoring_capture_session_frame');
      const res = await invoke<NavAuthoringCaptureFrameResult | NavAuthoringFrame>(
        'nav_authoring_capture_session_frame',
        {
          projectId: params.projectId,
          instanceId: params.instanceId,
          ...(params.sceneHint ? { sceneHint: params.sceneHint } : {}),
          authorized: params.authorized,
        },
      );
      return normalizeCaptureResult(res);
    },
    async authoringInspectProjectFrame(projectId, frameId) {
      if (!isTauri()) return requireHost('nav_authoring_inspect_project_frame');
      return invoke<NavAuthoringSanitizedFrameView>('nav_authoring_inspect_project_frame', {
        projectId,
        frameId,
      });
    },
    async authoringCalibrate(params) {
      if (!isTauri()) return requireHost('nav_authoring_calibrate');
      return invoke<NavAuthoringCalibrateResult>('nav_authoring_calibrate', {
        projectId: params.projectId,
        target: params.target,
        ...(params.frames ? { frames: params.frames } : {}),
        ...(params.fitMapGeometry !== undefined ? { fitMapGeometry: params.fitMapGeometry } : {}),
      });
    },
    async authoringReplay(params) {
      if (!isTauri()) return requireHost('nav_authoring_replay');
      return invoke<NavAuthoringReplayResult>('nav_authoring_replay', {
        projectId: params.projectId,
        questKey: params.questKey,
        ...(params.holdoutCases ? { holdoutCases: params.holdoutCases } : {}),
      });
    },
    async authoringExport(params) {
      if (!isTauri()) return requireHost('nav_authoring_export');
      return invoke<NavAuthoringExportResult>('nav_authoring_export', {
        projectId: params.projectId,
        selectedQuestKeys: params.selectedQuestKeys,
        packId: params.packId,
        packVersion: params.packVersion,
        displayName: params.displayName,
        ...(params.author ? { author: params.author } : {}),
        ...(params.allowPartialStarts !== undefined
          ? { allowPartialStarts: params.allowPartialStarts }
          : {}),
        ...(params.stripPrivacyRegions !== undefined
          ? { stripPrivacyRegions: params.stripPrivacyRegions }
          : {}),
      });
    },
    async authoringExportSanitizedProject(projectId, outputPath) {
      if (!isTauri()) return requireHost('nav_authoring_export_sanitized_project');
      return invoke<NavAuthoringSanitizedExportResult>('nav_authoring_export_sanitized_project', {
        projectId,
        ...(outputPath ? { outputPath } : {}),
      });
    },

    // UGC Nav Packs & Collections
    async installFromDiscussion(sourceId, discussionNumber, discussionId) {
      if (!isTauri()) return requireHost('ugc_nav_pack_install_from_discussion');
      return invoke<NavPackInstallResult>('ugc_nav_pack_install_from_discussion', {
        sourceId,
        discussionNumber,
        ...(discussionId ? { discussionId } : {}),
      });
    },
    async publishPackFile(params) {
      if (!isTauri()) return requireHost('ugc_nav_pack_publish_file');
      return invoke<UgcPublishResult>('ugc_nav_pack_publish_file', {
        sourceId: params.sourceId,
        title: params.title,
        introduction: params.introduction,
        filePath: params.filePath,
        ...(params.tags ? { tags: params.tags } : {}),
      });
    },
    async inspectNavCollection(repoUrl) {
      if (!isTauri()) return requireHost('ugc_nav_collection_inspect');
      const res = await invoke<NavCollectionInspectResult | NavCollectionIndex>(
        'ugc_nav_collection_inspect',
        { repoUrl },
      );
      return normalizeInspectResult(repoUrl, res);
    },
    async installFromNavCollection(repoUrl, packId) {
      if (!isTauri()) return requireHost('ugc_nav_collection_install_pack');
      return invoke<NavPackInstallResult>('ugc_nav_collection_install_pack', {
        repoUrl,
        packId,
      });
    },
    async subscribeNavCollection(repoUrl, name) {
      if (!isTauri()) return requireHost('ugc_nav_collection_subscribe');
      return invoke<NavCollectionSubscriptionRecord>('ugc_nav_collection_subscribe', {
        repoUrl,
        ...(name ? { name } : {}),
      });
    },
    async listNavCollections() {
      if (!isTauri()) return [];
      return invoke<NavCollectionSubscriptionRecord[]>('ugc_nav_collection_list');
    },
    async checkNavCollectionUpdates(subscriptionId) {
      if (!isTauri()) return [];
      return invoke<NavCollectionUpdateCheckResult[]>('ugc_nav_collection_check_updates', {
        ...(subscriptionId ? { subscriptionId } : {}),
      });
    },
    async unsubscribeNavCollection(subscriptionId) {
      if (!isTauri()) return requireHost('ugc_nav_collection_unsubscribe');
      return invoke<boolean>('ugc_nav_collection_unsubscribe', { subscriptionId });
    },

    async listenCatalogUpdated(callback) {
      if (!isTauri()) return () => {};
      try {
        const unlisten = await listen<NavigationCatalogSnapshot>(
          NAVIGATION_CATALOG_UPDATED_EVENT,
          (event) => {
            if (event.payload && typeof event.payload === 'object') {
              callback(event.payload);
            }
          },
        );
        return unlisten;
      } catch {
        return () => {};
      }
    },
  };
}

const defaultAdapter = createTauriNavigationPackAdapter();
let activeAdapter: NavigationPackBridgeAdapter = defaultAdapter;

declare global {
  interface Window {
    __FGAA_NAV_PACK_BRIDGE__?: NavigationPackBridgeAdapter;
  }
}

export function setNavigationPackBridgeAdapter(adapter: NavigationPackBridgeAdapter | null): void {
  activeAdapter = adapter ?? defaultAdapter;
}

export function getNavigationPackBridgeAdapter(): NavigationPackBridgeAdapter {
  if (activeAdapter !== defaultAdapter) return activeAdapter;
  if (typeof window !== 'undefined' && window.__FGAA_NAV_PACK_BRIDGE__) {
    return window.__FGAA_NAV_PACK_BRIDGE__;
  }
  return defaultAdapter;
}

export const navCatalogGet = () => getNavigationPackBridgeAdapter().getCatalog();
export const navPackList = () => getNavigationPackBridgeAdapter().listPacks();
export const navPackPreviewFile = (filePath: string) =>
  getNavigationPackBridgeAdapter().previewFile(filePath);
export const navPackInstallFile = (filePath: string, enableAfterInstall = true) =>
  getNavigationPackBridgeAdapter().installFile(filePath, enableAfterInstall);
export const navPackSetEnabled = (packId: string, sha256: string, enabled: boolean) =>
  getNavigationPackBridgeAdapter().setPackEnabled(packId, sha256, enabled);
export const navPackRemove = (packId: string, sha256: string) =>
  getNavigationPackBridgeAdapter().removePack(packId, sha256);
export const navPackSelectSource = (questKey: string, packId: string | null) =>
  getNavigationPackBridgeAdapter().selectSource(questKey, packId);
export const navPackRollback = () => getNavigationPackBridgeAdapter().rollback();

export const navAuthoringListProjects = () =>
  getNavigationPackBridgeAdapter().listAuthoringProjects();
export const navAuthoringCreateProject = (params: NavAuthoringCreateProjectParams) =>
  getNavigationPackBridgeAdapter().createAuthoringProject(params);
export const navAuthoringGetProject = (projectId: string) =>
  getNavigationPackBridgeAdapter().getAuthoringProject(projectId);
export const navAuthoringDeleteProject = (projectId: string) =>
  getNavigationPackBridgeAdapter().deleteAuthoringProject(projectId);
export const navAuthoringSeed = (params: NavAuthoringSeedParams) =>
  getNavigationPackBridgeAdapter().authoringSeed(params);
export const navAuthoringImportFrames = (params: NavAuthoringImportFramesParams) =>
  getNavigationPackBridgeAdapter().authoringImportFrames(params);
export const navAuthoringCaptureSessionFrame = (params: NavAuthoringCaptureSessionFrameParams) =>
  getNavigationPackBridgeAdapter().authoringCaptureSessionFrame(params);
export const navAuthoringInspectProjectFrame = (projectId: string, frameId: string) =>
  getNavigationPackBridgeAdapter().authoringInspectProjectFrame(projectId, frameId);
export const navAuthoringCalibrate = (params: NavAuthoringCalibrateParams) =>
  getNavigationPackBridgeAdapter().authoringCalibrate(params);
export const navAuthoringReplay = (params: NavAuthoringReplayParams) =>
  getNavigationPackBridgeAdapter().authoringReplay(params);
export const navAuthoringExport = (params: NavAuthoringExportParams) =>
  getNavigationPackBridgeAdapter().authoringExport(params);
export const navAuthoringExportSanitizedProject = (projectId: string, outputPath?: string | null) =>
  getNavigationPackBridgeAdapter().authoringExportSanitizedProject(projectId, outputPath);

export const ugcNavPackInstallFromDiscussion = (
  sourceId: string,
  discussionNumber: number,
  discussionId?: string | null,
) => getNavigationPackBridgeAdapter().installFromDiscussion(sourceId, discussionNumber, discussionId);
export const ugcNavPackPublishFile = (params: UgcNavPackPublishFileParams) =>
  getNavigationPackBridgeAdapter().publishPackFile(params);
export const ugcNavCollectionInspect = (repoUrl: string) =>
  getNavigationPackBridgeAdapter().inspectNavCollection(repoUrl);
export const ugcNavCollectionInstallPack = (repoUrl: string, packId: string) =>
  getNavigationPackBridgeAdapter().installFromNavCollection(repoUrl, packId);
export const ugcNavCollectionSubscribe = (repoUrl: string, name?: string | null) =>
  getNavigationPackBridgeAdapter().subscribeNavCollection(repoUrl, name);
export const ugcNavCollectionList = () => getNavigationPackBridgeAdapter().listNavCollections();
export const ugcNavCollectionCheckUpdates = (subscriptionId?: string | null) =>
  getNavigationPackBridgeAdapter().checkNavCollectionUpdates(subscriptionId);
export const ugcNavCollectionUnsubscribe = (subscriptionId: string) =>
  getNavigationPackBridgeAdapter().unsubscribeNavCollection(subscriptionId);

export const listenNavigationCatalogUpdated = (
  callback: (snapshot: NavigationCatalogSnapshot) => void,
) => getNavigationPackBridgeAdapter().listenCatalogUpdated(callback);
