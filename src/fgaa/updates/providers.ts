import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauri } from '@/utils/paths';
import {
  useAutomationComponentStore,
  type AutomationComponentProgress,
} from '../automationComponent';
import {
  useChaldeaDataStore,
  type ChaldeaDataStatus,
} from '../chaldea/chaldeaDataStore';
import type { AiModelsDevCatalog } from '../ai/modelCatalog';
import { getWikiLocConfig, syncLocalizationRepo } from '../chaldea/localization/wikiLocBridge';
import type { LocalizationRepoSyncResult } from '../chaldea/localization/types';
import type {
  CollectionSyncApplyPlan,
  CollectionUpdateCheckResult,
  ExternalSkillDetail,
  SkillUpdateCheckResult,
} from '../ugc/types';
import {
  ugcApplyExternalSkillUpdate,
  ugcCheckGitHubSkillUpdate,
  ugcListExternalSkills,
} from '../ugc/ugcBridge';
import type {
  BackgroundUpdateApplyResult,
  BackgroundUpdateCheckResult,
  BackgroundUpdateProvider,
  BackgroundUpdateProviderId,
} from './types';

const isTauriRuntime = () =>
  isTauri() || (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window);

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const AVATAR_VISION_OTA_PROGRESS_EVENT = 'avatar-vision-ota-progress';
export const ATLAS_MAP_DATA_PROGRESS_EVENT = 'atlas-map-data-progress';
export const AVATAR_VISION_SUMMARY_MODEL_AND_INDEX = 'avatar_vision_model_and_index';
export const AVATAR_VISION_SUMMARY_INDEX_ONLY = 'avatar_vision_index_only';

export const SUMMARY_PREFIX_PENDING_FILES = 'chaldea_pending_files:';
export const SUMMARY_PREFIX_ATLAS_MAP_COUNTS = 'atlas_map_counts:';
export const SUMMARY_PREFIX_ATLAS_MAP_PENDING = 'atlas_map_pending:';
export const SUMMARY_PREFIX_MODELS_CATALOG_COUNTS = 'models_catalog_counts:';
export const SUMMARY_PREFIX_UGC_COLLECTIONS_PENDING = 'ugc_collections_pending:';
export const SUMMARY_PREFIX_UGC_COLLECTIONS_APPLIED = 'ugc_collections_applied:';
export const SUMMARY_PREFIX_UGC_SKILLS_PENDING = 'ugc_skills_pending:';
export const SUMMARY_PREFIX_UGC_SKILLS_APPLIED = 'ugc_skills_applied:';
export const SUMMARY_PREFIX_WIKI_LOC_PENDING = 'wiki_loc_pending:';
export const SUMMARY_PREFIX_WIKI_LOC_PENDING_REPOS = 'wiki_loc_pending_repos:';
export const SUMMARY_PREFIX_WIKI_LOC_APPLIED = 'wiki_loc_applied:';

export const PROVIDER_COOLDOWN_MS: Record<BackgroundUpdateProviderId, number> = {
  chaldea_data: 30 * MINUTE_MS,
  atlas_map_data: 6 * HOUR_MS,
  automation_component: 60 * MINUTE_MS,
  avatar_vision: 6 * HOUR_MS,
  models_dev: 24 * HOUR_MS,
  ugc_collections: 30 * MINUTE_MS,
  ugc_skills: 30 * MINUTE_MS,
  wiki_localization: 30 * MINUTE_MS,
};

export interface AtlasMapCheckResponse {
  ok: boolean;
  region: string;
  hasUpdate: boolean;
  hasLocalData: boolean;
  currentHash?: string | null;
  availableHash?: string | null;
  remoteTimestamp?: number | null;
  estimatedBytes?: number | null;
  warCount: number;
  questCount: number;
  syncedRegions?: number;
  totalRegions?: number;
  pendingRegions?: string[];
  message?: string | null;
}

export interface AtlasMapUpdateResponse {
  ok: boolean;
  updated: boolean;
  region: string;
  hash?: string | null;
  warCount: number;
  questCount: number;
  bytesWritten: number;
  syncedRegions?: number;
  totalRegions?: number;
  updatedRegions?: string[];
  message?: string | null;
}

export interface AtlasMapProgressEvent {
  region: string;
  phase: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number | null;
  detail: string;
}

interface ChaldeaUpdateCheckResponse {
  ok?: boolean;
  hasUpdate: boolean;
  hasLocalData: boolean;
  localVersion: number;
  remoteVersion: number;
  updatedUtc?: string | null;
  pendingFiles: number;
  estimatedBytes: number;
  mirrorCn: boolean;
  message?: string | null;
}

interface ModelsCatalogCheckResponse {
  ok: boolean;
  hasUpdate: boolean;
  statusCode?: number | null;
  localEtag?: string | null;
  remoteEtag?: string | null;
  estimatedBytes?: number | null;
  message?: string | null;
}

interface ModelsCatalogUpdateResponse {
  ok: boolean;
  updated: boolean;
  etag?: string | null;
  providerCount?: number;
  modelCount?: number;
  catalog?: AiModelsDevCatalog | null;
  message?: string | null;
}

export interface AvatarVisionOtaStatusResponse {
  activeVersion: string | null;
  previousVersion: string | null;
  activeRoot: string | null;
  source: 'ota' | 'bundled' | 'unavailable';
  modelVersion: string | null;
  modelSha256: string | null;
  indexVersion: string | null;
  manifestUrl: string;
  pinnedRuns: string[];
  canRollback: boolean;
  lastError: string | null;
}

export interface AvatarVisionOtaCheckOnlyResponse {
  configured: boolean;
  hasUpdate: boolean;
  currentVersion: string | null;
  availableVersion: string | null;
  currentIndexVersion: string | null;
  availableIndexVersion: string | null;
  requiresModelDownload: boolean;
  estimatedBytes: number | null;
  manifestUrl: string;
  reason: string | null;
  message: string;
}

export interface AvatarVisionOtaInstallResponse {
  status: 'installed' | 'up_to_date' | 'rejected';
  activeVersion: string | null;
  previousVersion: string | null;
  indexVersion: string | null;
  modelSha256: string | null;
  reason: string | null;
  message: string;
}

export interface AvatarVisionOtaRollbackResponse {
  ok: boolean;
  activeVersion: string | null;
  previousVersion: string | null;
  reason: string | null;
  message: string;
}

export interface AvatarVisionOtaProgressEvent {
  phase: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number | null;
  detail: string;
}

function createChaldeaDataProvider(): BackgroundUpdateProvider {
  return {
    id: 'chaldea_data',
    group: 'core',
    cooldownMs: PROVIDER_COOLDOWN_MS.chaldea_data,
    async check(): Promise<BackgroundUpdateCheckResult> {
      const currentStatus = useChaldeaDataStore.getState().status;
      const fallbackCurrentVersion =
        currentStatus.dataVersion > 0 ? `v${currentStatus.dataVersion}` : undefined;
      if (!isTauriRuntime()) {
        return { hasUpdate: false, currentVersion: fallbackCurrentVersion };
      }

      const res = await invoke<ChaldeaUpdateCheckResponse>('chaldea_check_update', {
        mirrorCn: currentStatus.mirrorCn,
      });
      if (res.ok === false) {
        throw new Error(res.message || 'Failed to check Chaldea data update');
      }

      return {
        hasUpdate: Boolean(res.hasUpdate),
        currentVersion: res.localVersion > 0 ? `v${res.localVersion}` : undefined,
        availableVersion: res.remoteVersion > 0 ? `v${res.remoteVersion}` : undefined,
        estimatedBytes: res.estimatedBytes > 0 ? res.estimatedBytes : undefined,
        summary:
          res.pendingFiles > 0
            ? `${SUMMARY_PREFIX_PENDING_FILES}${res.pendingFiles}`
            : undefined,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      if (!isTauriRuntime()) {
        const localVer = useChaldeaDataStore.getState().status.dataVersion;
        return {
          updated: false,
          currentVersion: localVer > 0 ? `v${localVer}` : undefined,
        };
      }

      const forwardProgress = (st: ChaldeaDataStatus) => {
        const raw = typeof st.progress === 'number' && Number.isFinite(st.progress) ? st.progress : 0;
        const pct = raw <= 1 ? Math.round(Math.max(0, raw) * 100) : Math.round(Math.min(100, raw));
        onProgress({
          progress: pct,
          detail: st.detail || st.currentFile || undefined,
        });
      };

      const unsubscribe = useChaldeaDataStore.subscribe((state, prevState) => {
        if (
          state.status.progress !== prevState.status.progress ||
          state.status.detail !== prevState.status.detail ||
          state.status.currentFile !== prevState.status.currentFile ||
          state.status.phase !== prevState.status.phase
        ) {
          forwardProgress(state.status);
        }
      });

      try {
        await useChaldeaDataStore.getState().syncData({ force: false, background: true });
        const finalStatus = useChaldeaDataStore.getState().status;
        if (finalStatus.phase === 'error' || finalStatus.error) {
          throw new Error(
            finalStatus.error || finalStatus.detail || 'Failed to update Chaldea data',
          );
        }
        onProgress({
          progress: 100,
          detail: finalStatus.detail || undefined,
        });
        return {
          updated: true,
          currentVersion: finalStatus.dataVersion > 0 ? `v${finalStatus.dataVersion}` : undefined,
          summary: finalStatus.updatedUtc || undefined,
        };
      } finally {
        unsubscribe();
      }
    },
  };
}

function createAutomationComponentProvider(): BackgroundUpdateProvider {
  return {
    id: 'automation_component',
    group: 'core',
    cooldownMs: PROVIDER_COOLDOWN_MS.automation_component,
    async check(): Promise<BackgroundUpdateCheckResult> {
      if (!isTauriRuntime()) {
        const st = useAutomationComponentStore.getState().status;
        return {
          hasUpdate: false,
          currentVersion: st?.installedVersion ?? undefined,
        };
      }

      const st = await useAutomationComponentStore.getState().refreshStatus();
      if (!st) {
        throw new Error(
          useAutomationComponentStore.getState().lastMessage ||
            'Failed to check automation component status',
        );
      }

      const needsUpdate = Boolean(
        st &&
          ((st.installedVersion && st.targetVersion && st.installedVersion !== st.targetVersion) ||
            st.state === 'missing' ||
            st.state === 'needs_repair' ||
            st.state === 'error'),
      );

      return {
        hasUpdate: needsUpdate,
        currentVersion: st.installedVersion ?? undefined,
        availableVersion: st.targetVersion || undefined,
        estimatedBytes: st.downloadTotalBytes || undefined,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      if (!isTauriRuntime()) {
        const st = useAutomationComponentStore.getState().status;
        return {
          updated: false,
          currentVersion: st?.installedVersion ?? undefined,
        };
      }

      const forwardProgress = (progress: AutomationComponentProgress | null) => {
        if (!progress) return;
        const pct =
          progress.totalBytes > 0
            ? Math.round(
                Math.max(0, Math.min(1, progress.downloadedBytes / progress.totalBytes)) * 100,
              )
            : undefined;
        onProgress({
          progress: pct,
          detail: progress.currentFileLabel || progress.message || undefined,
        });
      };

      const unsubscribe = useAutomationComponentStore.subscribe((state, prevState) => {
        if (state.progress !== prevState.progress) {
          forwardProgress(state.progress);
        }
      });

      try {
        const result = await useAutomationComponentStore.getState().startInstall();
        if (!result?.ok) {
          const storeState = useAutomationComponentStore.getState();
          throw new Error(
            result?.message ||
              storeState.lastMessage ||
              storeState.status?.lastError ||
              'Failed to update automation component',
          );
        }
        const latestStatus = result.status ?? useAutomationComponentStore.getState().status;
        const requiresRestart = Boolean(result.requiresRestart || latestStatus?.requiresRestart);
        onProgress({ progress: 100, detail: result.message || undefined });
        return {
          updated: true,
          currentVersion: latestStatus?.installedVersion ?? latestStatus?.targetVersion ?? undefined,
          summary: result.message || undefined,
          requiresRestart,
        };
      } finally {
        unsubscribe();
      }
    },
  };
}

function createModelsDevProvider(): BackgroundUpdateProvider {
  return {
    id: 'models_dev',
    group: 'extension',
    cooldownMs: PROVIDER_COOLDOWN_MS.models_dev,
    async check(): Promise<BackgroundUpdateCheckResult> {
      const { getModelsDevCatalog } = await import('../ai/modelCatalog');
      const currentVersion = getModelsDevCatalog().generatedAt || null;
      if (!isTauri()) {
        return { hasUpdate: false, currentVersion };
      }
      const res = await invoke<ModelsCatalogCheckResponse>('fgaa_ai_check_models_catalog');
      if (!res.ok) {
        throw new Error(res.message || 'Failed to check models.dev catalog');
      }
      return {
        hasUpdate: Boolean(res.hasUpdate),
        currentVersion,
        estimatedBytes: res.estimatedBytes ?? null,
        summary: res.message || null,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      const { applyRuntimeModelsDevCatalog, getModelsDevCatalog } = await import(
        '../ai/modelCatalog'
      );
      if (!isTauri()) {
        return { updated: false, currentVersion: getModelsDevCatalog().generatedAt || null };
      }
      onProgress({ progress: 15 });
      const res = await invoke<ModelsCatalogUpdateResponse>('fgaa_ai_update_models_catalog');
      if (!res.ok) {
        throw new Error(res.message || 'Failed to update models.dev catalog');
      }
      onProgress({ progress: 85 });
      if (res.catalog) {
        applyRuntimeModelsDevCatalog(res.catalog);
      }
      onProgress({ progress: 100 });
      const currentVersion = res.catalog?.generatedAt ?? getModelsDevCatalog().generatedAt ?? null;
      const summary =
        typeof res.providerCount === 'number' && typeof res.modelCount === 'number'
          ? `${SUMMARY_PREFIX_MODELS_CATALOG_COUNTS}${res.providerCount}:${res.modelCount}`
          : (res.message ?? null);
      return {
        updated: Boolean(res.updated || res.catalog),
        currentVersion,
        summary,
      };
    },
  };
}

function createUgcCollectionsProvider(): BackgroundUpdateProvider {
  let lastPendingResults: CollectionUpdateCheckResult[] = [];

  return {
    id: 'ugc_collections',
    group: 'extension',
    cooldownMs: PROVIDER_COOLDOWN_MS.ugc_collections,
    async check(): Promise<BackgroundUpdateCheckResult> {
      if (!isTauri()) {
        lastPendingResults = [];
        return { hasUpdate: false };
      }

      const { useBattleCollectionsStore } = await import('../ugc/battleCollectionsStore');
      const store = useBattleCollectionsStore.getState();
      if (!store.loaded) {
        await store.load();
      }
      const subscribed = useBattleCollectionsStore
        .getState()
        .collections.filter((col) => col.kind === 'github_repo_subscription' && Boolean(col.subscription));

      if (subscribed.length === 0) {
        lastPendingResults = [];
        return { hasUpdate: false };
      }

      const results: CollectionUpdateCheckResult[] = [];
      let firstError: unknown = null;
      for (const col of subscribed) {
        try {
          const res = await useBattleCollectionsStore.getState().checkCollectionUpdate(col.id);
          results.push(res);
        } catch (err) {
          if (firstError === null) firstError = err;
        }
      }

      if (results.length === 0 && firstError !== null) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError));
      }

      const pending = results.filter((r) => r.hasUpdates);
      lastPendingResults = pending;

      if (pending.length === 0) {
        return { hasUpdate: false };
      }

      const hasConflicts = pending.some((r) => r.updatedConflict.length > 0);
      const totalChanges = pending.reduce(
        (sum, r) =>
          sum +
          r.added.length +
          r.updatedClean.length +
          r.updatedConflict.length +
          r.removedRemote.length,
        0,
      );

      return {
        hasUpdate: true,
        requiresManualReview: hasConflicts,
        itemCount: pending.length,
        summary: `${SUMMARY_PREFIX_UGC_COLLECTIONS_PENDING}${pending.length}:${totalChanges}`,
        reviewReason: hasConflicts ? 'collection_conflicts' : null,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      if (!isTauri()) {
        return { updated: false };
      }

      const { useBattleCollectionsStore } = await import('../ugc/battleCollectionsStore');
      const store = useBattleCollectionsStore.getState();
      const sourcePreviews =
        lastPendingResults.length > 0
          ? lastPendingResults
          : Object.values(store.updatePreviews).filter((p) => p.hasUpdates);

      const safeTargets = sourcePreviews.filter(
        (preview) => preview.hasUpdates && preview.updatedConflict.length === 0,
      );

      if (safeTargets.length === 0) {
        return { updated: false };
      }

      const colNameById = new Map(store.collections.map((c) => [c.id, c.name]));
      let appliedCount = 0;

      for (let i = 0; i < safeTargets.length; i += 1) {
        const preview = safeTargets[i];
        const colName = colNameById.get(preview.collectionId) ?? preview.collectionId;
        onProgress({
          progress: Math.round(((i + 0.2) / safeTargets.length) * 100),
          detail: colName,
        });

        const removedResolutions: CollectionSyncApplyPlan['removedResolutions'] = {};
        for (const rem of preview.removedRemote) {
          removedResolutions[rem.remotePath] = 'remove_from_collection_keep_local';
        }

        const plan: CollectionSyncApplyPlan = {
          applyAddedPaths: preview.added.map((item) => item.remotePath),
          applyUpdatedCleanPaths: preview.updatedClean.map((item) => item.remotePath),
          conflictResolutions: {},
          removedResolutions,
        };

        await useBattleCollectionsStore.getState().applyCollectionUpdate(preview.collectionId, plan);
        appliedCount += 1;

        onProgress({
          progress: Math.round(((i + 1) / safeTargets.length) * 100),
          detail: colName,
        });
      }

      lastPendingResults = lastPendingResults.filter(
        (p) => !safeTargets.some((t) => t.collectionId === p.collectionId),
      );

      return {
        updated: appliedCount > 0,
        summary: `${SUMMARY_PREFIX_UGC_COLLECTIONS_APPLIED}${appliedCount}`,
      };
    },
  };
}

function skillRequiresManualReview(result: SkillUpdateCheckResult): boolean {
  if (result.requiresPermissionReapproval) return true;
  const preview = result.preview;
  if (!preview) return false;
  return (
    preview.addedTools.length > 0 ||
    preview.addedEffects.length > 0 ||
    preview.unsupportedTools.length > 0
  );
}

function createUgcSkillsProvider(): BackgroundUpdateProvider {
  let lastSkillUpdates: SkillUpdateCheckResult[] = [];

  return {
    id: 'ugc_skills',
    group: 'extension',
    cooldownMs: PROVIDER_COOLDOWN_MS.ugc_skills,
    async check(): Promise<BackgroundUpdateCheckResult> {
      if (!isTauri()) {
        lastSkillUpdates = [];
        return { hasUpdate: false };
      }

      const installed = await ugcListExternalSkills();
      const repoSkillIds = installed
        .filter((s) => s.record.sourceKind === 'github_repo')
        .map((s) => s.record.qualifiedId);

      if (repoSkillIds.length === 0) {
        lastSkillUpdates = [];
        return { hasUpdate: false };
      }

      const results = await ugcCheckGitHubSkillUpdate({ qualifiedIds: repoSkillIds });
      const pending = results.filter((r) => r.hasUpdate && Boolean(r.preview));
      lastSkillUpdates = pending;

      if (pending.length === 0) {
        if (results.length > 0 && results.every((r) => r.status === 'error')) {
          throw new Error(results[0].errorMessage || 'Failed to check external skill updates');
        }
        return { hasUpdate: false };
      }

      const requiresReview = pending.some(skillRequiresManualReview);
      return {
        hasUpdate: true,
        requiresManualReview: requiresReview,
        itemCount: pending.length,
        summary: `${SUMMARY_PREFIX_UGC_SKILLS_PENDING}${pending.length}`,
        reviewReason: requiresReview ? 'skill_permission_reapproval' : null,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      if (!isTauri()) {
        return { updated: false };
      }

      // Strictly refuse to apply any skill that requires permission reapproval / privilege expansion.
      const safeTargets = lastSkillUpdates.filter(
        (item) => item.hasUpdate && Boolean(item.preview) && !skillRequiresManualReview(item),
      );

      if (safeTargets.length === 0) {
        return { updated: false };
      }

      const installed = await ugcListExternalSkills();
      const detailById = new Map<string, ExternalSkillDetail>(
        installed.map((item) => [item.record.qualifiedId, item]),
      );

      let appliedCount = 0;
      for (let i = 0; i < safeTargets.length; i += 1) {
        const item = safeTargets[i];
        const preview = item.preview!;
        const existing = detailById.get(item.qualifiedId);
        const manifestTools = new Set(preview.newPackage.manifest.tools ?? []);
        const manifestEffects = new Set(preview.newPackage.manifest.effects ?? []);
        const approvedTools = (existing?.record.approvedTools ?? []).filter((tool) =>
          manifestTools.has(tool),
        );
        const approvedEffects = (existing?.record.approvedEffects ?? []).filter((effect) =>
          manifestEffects.has(effect),
        );

        onProgress({
          progress: Math.round(((i + 0.2) / safeTargets.length) * 100),
          detail: item.qualifiedId,
        });

        await ugcApplyExternalSkillUpdate({
          qualifiedId: item.qualifiedId,
          approvedTools,
          approvedEffects,
          confirmPrivilegeExpansion: false,
        });
        appliedCount += 1;

        onProgress({
          progress: Math.round(((i + 1) / safeTargets.length) * 100),
          detail: item.qualifiedId,
        });
      }

      const { refreshSharedExternalSkills } = await import('../ai/aiHostBridge');
      await refreshSharedExternalSkills();
      lastSkillUpdates = lastSkillUpdates.filter(
        (item) => !safeTargets.some((t) => t.qualifiedId === item.qualifiedId),
      );

      return {
        updated: appliedCount > 0,
        summary: `${SUMMARY_PREFIX_UGC_SKILLS_APPLIED}${appliedCount}`,
      };
    },
  };
}

function createWikiLocalizationProvider(): BackgroundUpdateProvider {
  let pendingRepoIds: Array<{ id: string; name: string }> = [];

  return {
    id: 'wiki_localization',
    group: 'extension',
    cooldownMs: PROVIDER_COOLDOWN_MS.wiki_localization,
    async check(context): Promise<BackgroundUpdateCheckResult> {
      if (!isTauri()) {
        pendingRepoIds = [];
        return { hasUpdate: false };
      }

      const cfg = await getWikiLocConfig();
      if (!cfg.globalAutoUpdate.enabled) {
        pendingRepoIds = [];
        return { hasUpdate: false };
      }

      const eligible = cfg.subscriptions.filter(
        (sub) => sub.enabled && sub.autoUpdatePolicy !== 'manual_only',
      );
      if (eligible.length === 0) {
        pendingRepoIds = [];
        return { hasUpdate: false };
      }

      const results: LocalizationRepoSyncResult[] = [];
      let firstError: unknown = null;

      for (const sub of eligible) {
        try {
          // Use notify_only for check-only pass so no remote servant JSON payloads are downloaded yet.
          const res = await syncLocalizationRepo({
            subId: sub.id,
            force: Boolean(context?.force),
            applyMode: 'notify_only',
          });
          results.push(res);
        } catch (err) {
          if (firstError === null) firstError = err;
        }
      }

      if (results.length === 0 && firstError !== null) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError));
      }

      const pending = results.filter((r) => r.hasUpdates);
      pendingRepoIds = pending.map((r) => ({
        id: r.subscription.id,
        name: r.subscription.name,
      }));

      if (pending.length === 0) {
        return { hasUpdate: false };
      }

      const hasNotifyOnly = pending.some(
        (r) => r.subscription.autoUpdatePolicy === 'notify_only',
      );
      const changedServants = pending.reduce(
        (sum, r) =>
          sum + r.addedServantIds.length + r.updatedServantIds.length + r.removedServantIds.length,
        0,
      );

      return {
        hasUpdate: true,
        requiresManualReview: hasNotifyOnly,
        itemCount: pending.length,
        summary:
          changedServants > 0
            ? `${SUMMARY_PREFIX_WIKI_LOC_PENDING}${pending.length}:${changedServants}`
            : `${SUMMARY_PREFIX_WIKI_LOC_PENDING_REPOS}${pending.length}`,
        reviewReason: hasNotifyOnly ? 'wiki_loc_notify_only' : null,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      if (!isTauri()) {
        return { updated: false };
      }

      let targets = [...pendingRepoIds];
      if (targets.length === 0) {
        const cfg = await getWikiLocConfig();
        targets = cfg.subscriptions
          .filter((sub) => sub.enabled && sub.autoUpdatePolicy === 'auto_apply_safe')
          .map((sub) => ({ id: sub.id, name: sub.name }));
      }

      if (targets.length === 0) {
        return { updated: false };
      }

      let updatedCount = 0;
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i];
        onProgress({
          progress: Math.round(((i + 0.2) / targets.length) * 100),
          detail: target.name,
        });
        const res = await syncLocalizationRepo({
          subId: target.id,
          force: true,
          applyMode: 'auto_apply_safe',
        });
        if (!res.notModified || res.fetchedFiles > 0) {
          updatedCount += 1;
        }
        onProgress({
          progress: Math.round(((i + 1) / targets.length) * 100),
          detail: target.name,
        });
      }

      pendingRepoIds = [];

      const { useWikiLocalizationStore } = await import(
        '../chaldea/localization/useWikiLocalizationStore'
      );
      const locStore = useWikiLocalizationStore.getState();
      locStore.invalidateAllResolved();
      await Promise.all([
        locStore.loadConfig().catch(() => {}),
        locStore.loadMergedIndex().catch(() => {}),
      ]);

      return {
        updated: updatedCount > 0,
        summary: `${SUMMARY_PREFIX_WIKI_LOC_APPLIED}${updatedCount}`,
      };
    },
  };
}

export function createAvatarVisionProvider(): BackgroundUpdateProvider {
  let cachedManifestUrl: string | null = null;

  return {
    id: 'avatar_vision',
    group: 'core',
    cooldownMs: PROVIDER_COOLDOWN_MS.avatar_vision,
    async check(): Promise<BackgroundUpdateCheckResult> {
      if (!isTauriRuntime()) {
        cachedManifestUrl = null;
        return { hasUpdate: false };
      }

      const res = await invoke<AvatarVisionOtaCheckOnlyResponse>('avatar_vision_ota_check_only', {
        manifestUrl: null,
      });

      if (!res.configured) {
        cachedManifestUrl = null;
        return {
          hasUpdate: false,
          currentVersion: res.currentVersion ?? res.currentIndexVersion ?? null,
        };
      }

      cachedManifestUrl = res.manifestUrl || null;

      if (!res.hasUpdate && res.reason && res.reason !== 'up_to_date') {
        throw new Error(res.message || res.reason);
      }

      if (!res.hasUpdate) {
        return {
          hasUpdate: false,
          currentVersion: res.currentVersion ?? res.currentIndexVersion ?? null,
        };
      }

      const summary = res.requiresModelDownload
        ? AVATAR_VISION_SUMMARY_MODEL_AND_INDEX
        : AVATAR_VISION_SUMMARY_INDEX_ONLY;

      return {
        hasUpdate: true,
        currentVersion: res.currentVersion ?? res.currentIndexVersion ?? null,
        availableVersion: res.availableVersion ?? res.availableIndexVersion ?? null,
        estimatedBytes:
          typeof res.estimatedBytes === 'number' &&
          Number.isFinite(res.estimatedBytes) &&
          res.estimatedBytes > 0
            ? res.estimatedBytes
            : null,
        summary,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      if (!isTauriRuntime()) {
        return { updated: false };
      }

      let unlisten: UnlistenFn | null = null;
      try {
        unlisten = await listen<AvatarVisionOtaProgressEvent>(
          AVATAR_VISION_OTA_PROGRESS_EVENT,
          (event) => {
            const payload = event.payload;
            if (!payload) return;

            let pct: number | null = null;
            if (typeof payload.percent === 'number' && Number.isFinite(payload.percent)) {
              pct = Math.round(Math.max(0, Math.min(100, payload.percent)));
            } else if (
              typeof payload.totalBytes === 'number' &&
              Number.isFinite(payload.totalBytes) &&
              payload.totalBytes > 0 &&
              typeof payload.downloadedBytes === 'number' &&
              Number.isFinite(payload.downloadedBytes)
            ) {
              pct = Math.round(
                Math.max(0, Math.min(1, payload.downloadedBytes / payload.totalBytes)) * 100,
              );
            }

            onProgress({
              progress: pct,
              detail: payload.detail || payload.phase || undefined,
            });
          },
        );

        const res = await invoke<AvatarVisionOtaInstallResponse>(
          'avatar_vision_ota_check_and_install',
          {
            manifestUrl: cachedManifestUrl,
          },
        );

        if (res.status === 'rejected') {
          throw new Error(res.message || res.reason || 'Avatar vision OTA update rejected');
        }

        onProgress({ progress: 100, detail: res.message || undefined });
        const installedVersion = res.activeVersion ?? res.indexVersion ?? null;
        return {
          updated: res.status === 'installed',
          currentVersion: installedVersion,
          summary: installedVersion ? null : (res.message ?? null),
        };
      } finally {
        if (unlisten) {
          unlisten();
        }
      }
    },
  };
}

export function createAtlasMapDataProvider(): BackgroundUpdateProvider {
  return {
    id: 'atlas_map_data',
    group: 'core',
    cooldownMs: PROVIDER_COOLDOWN_MS.atlas_map_data,
    async check(): Promise<BackgroundUpdateCheckResult> {
      if (!isTauriRuntime()) {
        return { hasUpdate: false };
      }

      // Sync all 5 FGO regions (JP/CN/NA/TW/KR) — ~6.5 MB total first-time, ~1.3 MB incremental
      const res = await invoke<AtlasMapCheckResponse>('fgaa_atlas_map_check_update', {
        region: null,
      });
      if (!res.ok) {
        throw new Error(res.message || 'Failed to check Atlas map data update');
      }

      const pendingCount = res.pendingRegions?.length ?? 0;
      const totalRegions = res.totalRegions ?? 5;
      const syncedRegions = res.syncedRegions ?? 0;
      const currentVersion = res.currentHash || null;
      const availableVersion = res.hasUpdate ? res.availableHash || null : null;
      const summary =
        res.hasUpdate && pendingCount > 0
          ? `${SUMMARY_PREFIX_ATLAS_MAP_PENDING}${pendingCount}:${totalRegions}`
          : res.warCount > 0 && res.questCount > 0
            ? `${SUMMARY_PREFIX_ATLAS_MAP_COUNTS}${syncedRegions}/${totalRegions}:${res.warCount}:${res.questCount}`
            : null;

      return {
        hasUpdate: Boolean(res.hasUpdate),
        currentVersion,
        availableVersion,
        itemCount: pendingCount > 0 ? pendingCount : null,
        estimatedBytes:
          typeof res.estimatedBytes === 'number' &&
          Number.isFinite(res.estimatedBytes) &&
          res.estimatedBytes > 0
            ? res.estimatedBytes
            : null,
        summary,
      };
    },
    async apply(onProgress): Promise<BackgroundUpdateApplyResult> {
      if (!isTauriRuntime()) {
        return { updated: false };
      }

      let unlisten: UnlistenFn | null = null;
      try {
        unlisten = await listen<AtlasMapProgressEvent>(
          ATLAS_MAP_DATA_PROGRESS_EVENT,
          (event) => {
            const payload = event.payload;
            if (!payload) return;
            const pct =
              typeof payload.percent === 'number' && Number.isFinite(payload.percent)
                ? Math.round(Math.max(0, Math.min(100, payload.percent)))
                : null;
            onProgress({
              progress: pct,
              detail: payload.detail || payload.phase || undefined,
            });
          },
        );

        const res = await invoke<AtlasMapUpdateResponse>('fgaa_atlas_map_update', {
          region: null,
        });
        if (!res.ok) {
          throw new Error(res.message || 'Failed to update Atlas map data');
        }

        const totalRegions = res.totalRegions ?? 5;
        const syncedRegions = res.syncedRegions ?? totalRegions;
        const currentVersion = res.hash || `${syncedRegions}/${totalRegions}`;
        const summary =
          res.warCount > 0 && res.questCount > 0
            ? `${SUMMARY_PREFIX_ATLAS_MAP_COUNTS}${syncedRegions}/${totalRegions}:${res.warCount}:${res.questCount}`
            : null;
        onProgress({ progress: 100, detail: res.message || undefined });
        return {
          updated: Boolean(res.updated),
          currentVersion,
          summary,
        };
      } finally {
        if (unlisten) {
          unlisten();
        }
      }
    },
  };
}

let defaultProvidersSingleton: BackgroundUpdateProvider[] | null = null;

export function createDefaultBackgroundUpdateProviders(): BackgroundUpdateProvider[] {
  return [
    createChaldeaDataProvider(),
    createAtlasMapDataProvider(),
    createAutomationComponentProvider(),
    createAvatarVisionProvider(),
    createModelsDevProvider(),
    createUgcCollectionsProvider(),
    createUgcSkillsProvider(),
    createWikiLocalizationProvider(),
  ];
}

export function getDefaultBackgroundUpdateProviders(): BackgroundUpdateProvider[] {
  if (!defaultProvidersSingleton) {
    defaultProvidersSingleton = createDefaultBackgroundUpdateProviders();
  }
  return defaultProvidersSingleton;
}
