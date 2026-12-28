import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import { isTauri } from '@/utils/paths';
import type { FgaConfig } from '../battleLibrary';
import type { ControlledSkillCatalog, ExternalSkillRuntimePackage } from '../ai/skillCatalog';
import type {
  BattleCollectionsDocument,
  CollectionUpdateCheckResult,
  ExportBundleEntryInput,
  ExportBundleResult,
  ExternalSkillDetail,
  ExternalSkillPackageInput,
  ExternalSkillRecord,
  ExternalSkillSourceMetaInput,
  FetchedGitHubCollection,
  FetchedGitHubSkill,
  GitHubRepoInspectResult,
  GitHubRepoRef,
  SkillUpdateCheckResult,
  UgcDeleteDiscussionResult,
  UgcDiscussionKind,
  UgcDiscussionListResult,
  UgcLoadedDiscussion,
  UgcManualSubmission,
  UgcPublishPayload,
  UgcPublishResult,
  UgcSettings,
  UgcTestSourceResult,
  UgcTokenStatus,
} from './types';

export interface UgcBridgeAdapter {
  getSettings(): Promise<UgcSettings>;
  saveSettings(settings: UgcSettings): Promise<UgcSettings>;
  tokenStatus(): Promise<UgcTokenStatus>;
  saveToken(token: string): Promise<UgcTokenStatus>;
  clearToken(): Promise<UgcTokenStatus>;
  testSource(params: {
    sourceId: string;
    categoryKind: UgcDiscussionKind;
  }): Promise<UgcTestSourceResult>;
  listDiscussions(params: {
    sourceId: string;
    kind: UgcDiscussionKind;
    query?: string;
    page?: number;
    cursor?: string | null;
    mineOnly?: boolean;
  }): Promise<UgcDiscussionListResult>;
  loadDiscussion(params: {
    sourceId: string;
    kind: UgcDiscussionKind;
    discussionId: string;
    discussionNumber?: number | null;
  }): Promise<UgcLoadedDiscussion>;
  loadDiscussionByUrl(params: {
    kind: UgcDiscussionKind;
    url: string;
  }): Promise<UgcLoadedDiscussion>;
  publishDiscussion(params: {
    sourceId: string;
    kind: UgcDiscussionKind;
    title: string;
    introduction: string;
    payload: UgcPublishPayload;
  }): Promise<UgcPublishResult>;
  buildManualSubmission(params: {
    kind: UgcDiscussionKind;
    title: string;
    introduction: string;
    payload: UgcPublishPayload;
  }): Promise<UgcManualSubmission>;
  deleteDiscussion(params: {
    sourceId: string;
    discussionId: string;
  }): Promise<UgcDeleteDiscussionResult>;
  inspectGitHubRepo(params: {
    url: string;
    expectedKind:
      | 'party_collection'
      | 'ai_skill'
      | 'ai_skill_single'
      | 'ai_skill_directory'
      | 'wiki_localization_repo'
      | 'navigation_pack_collection';
  }): Promise<GitHubRepoInspectResult>;
  fetchGitHubCollection(params: { repoRef: GitHubRepoRef }): Promise<FetchedGitHubCollection>;
  checkGitHubCollectionUpdate(params: {
    collectionId: string;
    currentEntries?: Record<string, FgaConfig> | null;
  }): Promise<CollectionUpdateCheckResult>;
  fetchGitHubSkills(params: {
    repoRef: GitHubRepoRef;
    selectedSubpaths?: string[] | null;
  }): Promise<FetchedGitHubSkill[]>;
  checkGitHubSkillUpdate(params?: {
    qualifiedIds?: string[] | null;
  }): Promise<SkillUpdateCheckResult[]>;
  loadCollections(): Promise<BattleCollectionsDocument>;
  saveCollections(params: {
    expectedRevision?: string | null;
    document: BattleCollectionsDocument;
  }): Promise<{ revision: string }>;
  exportCollectionRepoBundle(params: {
    collectionId: string;
    entries: ExportBundleEntryInput[];
    targetPath?: string | null;
  }): Promise<ExportBundleResult>;
  listExternalSkills(): Promise<ExternalSkillDetail[]>;
  installExternalSkill(params: {
    pkg: ExternalSkillPackageInput;
    sourceMeta: ExternalSkillSourceMetaInput;
    approvedTools: string[];
    approvedEffects: string[];
    enableAfterInstall?: boolean;
  }): Promise<ExternalSkillRecord>;
  applyExternalSkillUpdate(params: {
    qualifiedId: string;
    approvedTools: string[];
    approvedEffects: string[];
    confirmPrivilegeExpansion?: boolean;
  }): Promise<ExternalSkillRecord>;
  setExternalSkillEnabled(params: {
    qualifiedId: string;
    enabled: boolean;
  }): Promise<ExternalSkillRecord>;
  uninstallExternalSkill(params: { qualifiedId: string }): Promise<{ removed: boolean }>;
}

const FALLBACK_SETTINGS_KEY = 'fgaa.ugc.settings.v1';
const FALLBACK_COLLECTIONS_KEY = 'fgaa.ugc.collections.v1';
const FALLBACK_SKILLS_KEY = 'fgaa.ugc.external-skills.v1';

export const DEFAULT_OFFICIAL_UGC_SOURCE = {
  id: 'official',
  displayName: 'FGAA Official Community Source',
  url: 'https://github.com/Heptagon196/FGAA',
  owner: 'Heptagon196',
  repo: 'FGAA',
  partyCategory: '配队',
  skillCategory: 'AI 技能',
  localizationCategory: '图鉴汉化',
  navigationCategory: '导航适配',
  enabled: true,
  readonly: true,
} as const;

export function getOfficialUgcSourceDisplayName(): string {
  return i18n.isInitialized
    ? i18n.t('ugc.settings.officialSourceName', {
        ns: 'fgaa',
        defaultValue: DEFAULT_OFFICIAL_UGC_SOURCE.displayName,
      })
    : DEFAULT_OFFICIAL_UGC_SOURCE.displayName;
}

export function createDefaultUgcSettings(): UgcSettings {
  return {
    schemaVersion: 1,
    useToken: true,
    proxyOverride: null,
    effectiveProxy: null,
    sources: [{ ...DEFAULT_OFFICIAL_UGC_SOURCE, displayName: getOfficialUgcSourceDisplayName() }],
  };
}

function safeStorageGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota or SSR errors.
  }
}

function createTauriUgcAdapter(): UgcBridgeAdapter {
  const requireHost = (op: string): never => {
    throw new Error(`UGC_HOST_REQUIRED: ${op} requires Tauri desktop or Android host runtime`);
  };

  return {
    async getSettings() {
      if (!isTauri()) {
        const raw = safeStorageGet(FALLBACK_SETTINGS_KEY);
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as UgcSettings;
            return {
              ...parsed,
              sources: (parsed.sources ?? []).map((src) => ({
                ...src,
                localizationCategory: src.localizationCategory || '图鉴汉化',
                navigationCategory: src.navigationCategory || '导航适配',
              })),
            };
          } catch {
            // Fall through to default
          }
        }
        return createDefaultUgcSettings();
      }
      return invoke<UgcSettings>('fgaa_ugc_get_settings');
    },
    async saveSettings(settings) {
      if (!isTauri()) {
        const normalizedSources = (
          settings.sources.some((s) => s.id === 'official')
            ? settings.sources
            : [{ ...DEFAULT_OFFICIAL_UGC_SOURCE }, ...settings.sources]
        ).map((src) => ({
          ...src,
          localizationCategory: src.localizationCategory || '图鉴汉化',
          navigationCategory: src.navigationCategory || '导航适配',
        }));
        const normalized: UgcSettings = {
          ...settings,
          schemaVersion: 1,
          sources: normalizedSources,
        };
        safeStorageSet(FALLBACK_SETTINGS_KEY, JSON.stringify(normalized));
        return normalized;
      }
      return invoke<UgcSettings>('fgaa_ugc_save_settings', { settings });
    },
    async tokenStatus() {
      if (!isTauri()) {
        return {
          configured: false,
          enabled: false,
          login: null,
          tokenHint: null,
          backend: 'browser_disabled',
        };
      }
      return invoke<UgcTokenStatus>('fgaa_ugc_token_status');
    },
    async saveToken(token) {
      if (!isTauri()) return requireHost('saveToken');
      return invoke<UgcTokenStatus>('fgaa_ugc_save_token', { token });
    },
    async clearToken() {
      if (!isTauri()) {
        return {
          configured: false,
          enabled: false,
          login: null,
          tokenHint: null,
          backend: 'browser_disabled',
        };
      }
      return invoke<UgcTokenStatus>('fgaa_ugc_clear_token');
    },
    async testSource(params) {
      if (!isTauri()) return requireHost('testSource');
      return invoke<UgcTestSourceResult>('fgaa_ugc_test_source', params);
    },
    async listDiscussions(params) {
      if (!isTauri()) return requireHost('listDiscussions');
      return invoke<UgcDiscussionListResult>('fgaa_ugc_list_discussions', params);
    },
    async loadDiscussion(params) {
      if (!isTauri()) return requireHost('loadDiscussion');
      return invoke<UgcLoadedDiscussion>('fgaa_ugc_load_discussion', params);
    },
    async loadDiscussionByUrl(params) {
      if (!isTauri()) return requireHost('loadDiscussionByUrl');
      return invoke<UgcLoadedDiscussion>('fgaa_ugc_load_discussion_by_url', params);
    },
    async publishDiscussion(params) {
      if (!isTauri()) return requireHost('publishDiscussion');
      return invoke<UgcPublishResult>('fgaa_ugc_publish_discussion', params);
    },
    async buildManualSubmission(params) {
      if (!isTauri()) return requireHost('buildManualSubmission');
      return invoke<UgcManualSubmission>('fgaa_ugc_build_manual_submission', params);
    },
    async deleteDiscussion(params) {
      if (!isTauri()) return requireHost('deleteDiscussion');
      return invoke<UgcDeleteDiscussionResult>('fgaa_ugc_delete_discussion', params);
    },
    async inspectGitHubRepo(params) {
      if (!isTauri()) return requireHost('inspectGitHubRepo');
      return invoke<GitHubRepoInspectResult>('fgaa_ugc_inspect_github_repo', params);
    },
    async fetchGitHubCollection(params) {
      if (!isTauri()) return requireHost('fetchGitHubCollection');
      return invoke<FetchedGitHubCollection>('fgaa_ugc_fetch_github_collection', params);
    },
    async checkGitHubCollectionUpdate(params) {
      if (!isTauri()) return requireHost('checkGitHubCollectionUpdate');
      return invoke<CollectionUpdateCheckResult>('fgaa_ugc_check_github_collection_update', params);
    },
    async fetchGitHubSkills(params) {
      if (!isTauri()) return requireHost('fetchGitHubSkills');
      return invoke<FetchedGitHubSkill[]>('fgaa_ugc_fetch_github_skills', params);
    },
    async checkGitHubSkillUpdate(params) {
      if (!isTauri()) return requireHost('checkGitHubSkillUpdate');
      return invoke<SkillUpdateCheckResult[]>('fgaa_ugc_check_github_skill_update', params ?? {});
    },
    async loadCollections() {
      if (!isTauri()) {
        const raw = safeStorageGet(FALLBACK_COLLECTIONS_KEY);
        if (raw) {
          try {
            return JSON.parse(raw) as BattleCollectionsDocument;
          } catch {
            // Fall through
          }
        }
        return { version: 1, revision: 'local-0', collections: [] };
      }
      return invoke<BattleCollectionsDocument>('fgaa_ugc_load_collections');
    },
    async saveCollections(params) {
      if (!isTauri()) {
        const nextRev = `local-${Date.now().toString(36)}`;
        const stored: BattleCollectionsDocument = {
          version: 1,
          revision: nextRev,
          collections: params.document.collections,
        };
        safeStorageSet(FALLBACK_COLLECTIONS_KEY, JSON.stringify(stored));
        return { revision: nextRev };
      }
      return invoke<{ revision: string }>('fgaa_ugc_save_collections', params);
    },
    async exportCollectionRepoBundle(params) {
      if (!isTauri()) return requireHost('exportCollectionRepoBundle');
      return invoke<ExportBundleResult>('fgaa_ugc_export_collection_repo_bundle', params);
    },
    async listExternalSkills() {
      if (!isTauri()) {
        const raw = safeStorageGet(FALLBACK_SKILLS_KEY);
        if (raw) {
          try {
            return JSON.parse(raw) as ExternalSkillDetail[];
          } catch {
            // Fall through
          }
        }
        return [];
      }
      return invoke<ExternalSkillDetail[]>('fgaa_ugc_list_external_skills');
    },
    async installExternalSkill(params) {
      if (!isTauri()) return requireHost('installExternalSkill');
      return invoke<ExternalSkillRecord>('fgaa_ugc_install_external_skill', params);
    },
    async applyExternalSkillUpdate(params) {
      if (!isTauri()) return requireHost('applyExternalSkillUpdate');
      return invoke<ExternalSkillRecord>('fgaa_ugc_apply_external_skill_update', params);
    },
    async setExternalSkillEnabled(params) {
      if (!isTauri()) return requireHost('setExternalSkillEnabled');
      return invoke<ExternalSkillRecord>('fgaa_ugc_set_external_skill_enabled', params);
    },
    async uninstallExternalSkill(params) {
      if (!isTauri()) return requireHost('uninstallExternalSkill');
      return invoke<{ removed: boolean }>('fgaa_ugc_uninstall_external_skill', params);
    },
  };
}

const defaultAdapter = createTauriUgcAdapter();
let activeAdapter: UgcBridgeAdapter = defaultAdapter;

export function setUgcBridgeAdapter(adapter: UgcBridgeAdapter | null): void {
  activeAdapter = adapter ?? defaultAdapter;
}

export function getUgcBridgeAdapter(): UgcBridgeAdapter {
  return activeAdapter;
}

export const ugcGetSettings = () => activeAdapter.getSettings();
export const ugcSaveSettings = (settings: UgcSettings) => activeAdapter.saveSettings(settings);
export const ugcTokenStatus = () => activeAdapter.tokenStatus();
export const ugcSaveToken = (token: string) => activeAdapter.saveToken(token);
export const ugcClearToken = () => activeAdapter.clearToken();
export const ugcTestSource = (params: { sourceId: string; categoryKind: UgcDiscussionKind }) =>
  activeAdapter.testSource(params);
export const ugcListDiscussions = (params: Parameters<UgcBridgeAdapter['listDiscussions']>[0]) =>
  activeAdapter.listDiscussions(params);
export const ugcLoadDiscussion = (params: Parameters<UgcBridgeAdapter['loadDiscussion']>[0]) =>
  activeAdapter.loadDiscussion(params);
export const ugcLoadDiscussionByUrl = (
  params: Parameters<UgcBridgeAdapter['loadDiscussionByUrl']>[0],
) => activeAdapter.loadDiscussionByUrl(params);
export const ugcPublishDiscussion = (
  params: Parameters<UgcBridgeAdapter['publishDiscussion']>[0],
) => activeAdapter.publishDiscussion(params);
export const ugcBuildManualSubmission = (
  params: Parameters<UgcBridgeAdapter['buildManualSubmission']>[0],
) => activeAdapter.buildManualSubmission(params);
export const ugcDeleteDiscussion = (
  params: Parameters<UgcBridgeAdapter['deleteDiscussion']>[0],
) => activeAdapter.deleteDiscussion(params);
export const ugcInspectGitHubRepo = (
  params: Parameters<UgcBridgeAdapter['inspectGitHubRepo']>[0],
) => activeAdapter.inspectGitHubRepo(params);
export const ugcFetchGitHubCollection = (
  params: Parameters<UgcBridgeAdapter['fetchGitHubCollection']>[0],
) => activeAdapter.fetchGitHubCollection(params);
export const ugcCheckGitHubCollectionUpdate = (
  params: Parameters<UgcBridgeAdapter['checkGitHubCollectionUpdate']>[0],
) => activeAdapter.checkGitHubCollectionUpdate(params);
export const ugcFetchGitHubSkills = (
  params: Parameters<UgcBridgeAdapter['fetchGitHubSkills']>[0],
) => activeAdapter.fetchGitHubSkills(params);
export const ugcCheckGitHubSkillUpdate = (
  params?: Parameters<UgcBridgeAdapter['checkGitHubSkillUpdate']>[0],
) => activeAdapter.checkGitHubSkillUpdate(params);
export const ugcLoadCollections = () => activeAdapter.loadCollections();
export const ugcSaveCollections = (params: Parameters<UgcBridgeAdapter['saveCollections']>[0]) =>
  activeAdapter.saveCollections(params);
export const ugcExportCollectionRepoBundle = (
  params: Parameters<UgcBridgeAdapter['exportCollectionRepoBundle']>[0],
) => activeAdapter.exportCollectionRepoBundle(params);
export const ugcListExternalSkills = () => activeAdapter.listExternalSkills();
export const ugcInstallExternalSkill = (
  params: Parameters<UgcBridgeAdapter['installExternalSkill']>[0],
) => activeAdapter.installExternalSkill(params);
export const ugcApplyExternalSkillUpdate = (
  params: Parameters<UgcBridgeAdapter['applyExternalSkillUpdate']>[0],
) => activeAdapter.applyExternalSkillUpdate(params);
export const ugcSetExternalSkillEnabled = (
  params: Parameters<UgcBridgeAdapter['setExternalSkillEnabled']>[0],
) => activeAdapter.setExternalSkillEnabled(params);
export const ugcUninstallExternalSkill = (
  params: Parameters<UgcBridgeAdapter['uninstallExternalSkill']>[0],
) => activeAdapter.uninstallExternalSkill(params);

export function toExternalSkillRuntimePackage(
  detail: ExternalSkillDetail,
): ExternalSkillRuntimePackage {
  const { record, pkg } = detail;
  const localImportLabel = i18n.isInitialized
    ? i18n.t('ugc.skills.localImportSource', { ns: 'fgaa', defaultValue: 'Local Import' })
    : 'Local Import';
  const sourceLabel =
    record.sourceKind === 'github_repo'
      ? record.repoTracking?.repoRef.canonicalUrl || record.originUrl || 'GitHub Repo'
      : record.sourceKind === 'discussion'
        ? record.originUrl || 'GitHub Discussions'
        : localImportLabel;
  const references = pkg.references
    ? Object.entries(pkg.references).map(([path, content]) => ({ path, content }))
    : undefined;
  return {
    id: record.qualifiedId,
    version: record.version,
    title: pkg.manifest.title || record.title,
    titleEn: pkg.manifest.titleEn,
    when: pkg.manifest.when,
    notWhen: pkg.manifest.notWhen,
    requires: [...(pkg.manifest.requires ?? [])],
    optional: pkg.manifest.optional ? [...pkg.manifest.optional] : undefined,
    produces: [...(pkg.manifest.produces ?? [])],
    tools: [...(pkg.manifest.tools ?? [])],
    effects: [...(pkg.manifest.effects ?? [])],
    outcomes: [...(pkg.manifest.outcomes ?? [])],
    maxToolCalls: pkg.manifest.maxToolCalls,
    instructions: pkg.instructions,
    origin: 'external',
    enabled: record.enabled,
    approvedTools: [...record.approvedTools],
    approvedEffects: [...record.approvedEffects],
    sourceKind: record.sourceKind,
    sourceLabel,
    originUrl: record.originUrl ?? null,
    references,
  };
}

/**
 * Fetches installed external skills from host storage and hot-reloads them into the
 * ControlledSkillCatalog without requiring an app restart.
 */
export async function syncExternalSkillsToCatalog(
  catalog: ControlledSkillCatalog,
): Promise<ExternalSkillDetail[]> {
  try {
    const details = await ugcListExternalSkills();
    const runtimePkgs = details
      .filter((item) => item.record.enabled)
      .map(toExternalSkillRuntimePackage);
    catalog.replaceExternalSkills(runtimePkgs);
    return details;
  } catch {
    return [];
  }
}
