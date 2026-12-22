import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import { isTauri } from '@/utils/paths';
import type {
  ExportBundleResult,
  GitHubRepoRef,
  UgcDiscussionSummary,
} from '../../ugc/types';
import { formatLocalizationModuleShortTag } from './wikiLocI18n';
import type {
  BuildServantPackMetaOverrides,
  BuiltServantLocalizationPack,
  ExportLocalizationRepoMetaInput,
  LocalizationBatchSyncSummary,
  LocalizationEntityKind,
  LocalizationManualEntityKind,
  LocalizationModule,
  LocalizationQuality,
  LocalizationRepoSubscriptionRecord,
  LocalizationRepoSyncResult,
  ResolvedEntityLocalization,
  ResolvedServantLocalization,
  ServantLocalizationOverride,
  ServantLocalizationPack,
  SinglePackSourceMetaInput,
  SingleServantPackRecord,
  SubscribeLocalizationRepoOptions,
  UpdateLocalizationSubscriptionPatch,
  WikiLocalizationConfigDocument,
  WikiLocalizationMergedIndex,
} from './types';

export interface WikiLocBridgeAdapter {
  getConfig(): Promise<WikiLocalizationConfigDocument>;
  saveConfig(config: WikiLocalizationConfigDocument): Promise<WikiLocalizationConfigDocument>;
  getMergedIndex(): Promise<WikiLocalizationMergedIndex>;
  resolveServant(svtId: number): Promise<ResolvedServantLocalization>;
  resolveEntity(kind: LocalizationEntityKind, id: number): Promise<ResolvedEntityLocalization>;
  setServantOverride(
    svtId: number,
    override: ServantLocalizationOverride,
  ): Promise<WikiLocalizationConfigDocument>;
  saveManualField(params: {
    kind: LocalizationManualEntityKind;
    id: number;
    fieldKey: string;
    text: string | null;
  }): Promise<ResolvedServantLocalization>;
  importSinglePack(params: {
    pack: ServantLocalizationPack;
    sourceMeta: SinglePackSourceMetaInput;
    selectedModules: LocalizationModule[];
  }): Promise<SingleServantPackRecord>;
  removeSinglePack(packId: string): Promise<{ removed: boolean }>;
  subscribeRepo(params: {
    repoRef: GitHubRepoRef;
    discussionUrl?: string | null;
    options: SubscribeLocalizationRepoOptions;
  }): Promise<LocalizationRepoSyncResult>;
  updateSubscription(params: {
    subId: string;
    patch: UpdateLocalizationSubscriptionPatch;
  }): Promise<LocalizationRepoSubscriptionRecord>;
  unsubscribeRepo(subId: string): Promise<{ removed: boolean }>;
  syncRepo(params: {
    subId: string;
    force?: boolean;
    applyMode?: 'auto_apply_safe' | 'notify_only' | 'force_apply';
  }): Promise<LocalizationRepoSyncResult>;
  syncAllRepos(params: {
    trigger: 'manual' | 'startup' | 'post_chaldea_sync';
    isMeteredOrCellular?: boolean;
  }): Promise<LocalizationBatchSyncSummary>;
  buildServantPack(params: {
    svtId: number;
    modules: LocalizationModule[];
    includeBondCe: boolean;
    quality: LocalizationQuality;
    metaOverrides?: BuildServantPackMetaOverrides | null;
  }): Promise<BuiltServantLocalizationPack>;
  exportRepoBundle(params: {
    svtIds: number[];
    modules: LocalizationModule[];
    includeBondCe: boolean;
    repoMeta: ExportLocalizationRepoMetaInput;
    targetPath?: string | null;
  }): Promise<ExportBundleResult>;
}

const FALLBACK_CONFIG_KEY = 'fgaa.wiki.loc.config.v1';
const FALLBACK_INDEX_KEY = 'fgaa.wiki.loc.index.v1';
const FALLBACK_MANUAL_KEY = 'fgaa.wiki.loc.manual.v1';

export function createDefaultWikiLocalizationConfig(): WikiLocalizationConfigDocument {
  return {
    version: 1,
    globalAutoUpdate: {
      enabled: true,
      checkOnStartup: true,
      checkAfterChaldeaSync: true,
      minIntervalHours: 6,
      androidWifiOnly: true,
    },
    displayPreference: {
      defaultTextPriority: 'community_first',
      defaultVoiceJpPriority: 'community_proofread_first',
      servantOverrides: {},
    },
    subscriptions: [],
    singlePacks: [],
  };
}

export function createEmptyMergedIndex(): WikiLocalizationMergedIndex {
  return {
    updatedAt: '',
    servants: {},
  };
}

export function createEmptyResolvedServant(svtId: number): ResolvedServantLocalization {
  return {
    svtId,
    textFields: {},
    voiceTranscripts: {},
    activeSources: [],
    manualFields: {},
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
    // Ignore browser quota / SSR errors.
  }
}

function readFallbackConfig(): WikiLocalizationConfigDocument {
  const raw = safeStorageGet(FALLBACK_CONFIG_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<WikiLocalizationConfigDocument>;
      const def = createDefaultWikiLocalizationConfig();
      return {
        version: 1,
        globalAutoUpdate: { ...def.globalAutoUpdate, ...(parsed.globalAutoUpdate ?? {}) },
        displayPreference: {
          ...def.displayPreference,
          ...(parsed.displayPreference ?? {}),
          servantOverrides: parsed.displayPreference?.servantOverrides ?? {},
        },
        subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
        singlePacks: Array.isArray(parsed.singlePacks) ? parsed.singlePacks : [],
      };
    } catch {
      // Fall through to default
    }
  }
  return createDefaultWikiLocalizationConfig();
}

function readFallbackIndex(): WikiLocalizationMergedIndex {
  const raw = safeStorageGet(FALLBACK_INDEX_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as WikiLocalizationMergedIndex;
      if (parsed && typeof parsed.servants === 'object') return parsed;
    } catch {
      // Fall through
    }
  }
  return createEmptyMergedIndex();
}

function readFallbackManualMap(): Record<string, Record<string, string>> {
  const raw = safeStorageGet(FALLBACK_MANUAL_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, Record<string, string>>;
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Fall through
    }
  }
  return {};
}

function createTauriWikiLocAdapter(): WikiLocBridgeAdapter {
  const requireHost = (op: string): never => {
    throw new Error(`WIKI_LOC_HOST_REQUIRED: ${op} requires Tauri desktop or Android host runtime`);
  };

  return {
    async getConfig() {
      if (!isTauri()) return readFallbackConfig();
      return invoke<WikiLocalizationConfigDocument>('fgaa_wiki_loc_get_config');
    },
    async saveConfig(config) {
      if (!isTauri()) {
        const normalized: WikiLocalizationConfigDocument = { ...config, version: 1 };
        safeStorageSet(FALLBACK_CONFIG_KEY, JSON.stringify(normalized));
        return normalized;
      }
      return invoke<WikiLocalizationConfigDocument>('fgaa_wiki_loc_save_config', { config });
    },
    async getMergedIndex() {
      if (!isTauri()) return readFallbackIndex();
      return invoke<WikiLocalizationMergedIndex>('fgaa_wiki_loc_get_merged_index');
    },
    async resolveServant(svtId) {
      if (!isTauri()) {
        const cfg = readFallbackConfig();
        const manualAll = readFallbackManualMap();
        const manualFields = manualAll[`servant:${svtId}`] ?? {};
        const manualLabel = i18n.isInitialized
          ? i18n.t('voiceAsr.provenance.localManual', {
              ns: 'fgaa',
              defaultValue: 'Local Manual Revision',
            })
          : 'Local Manual Revision';
        const textFields: ResolvedServantLocalization['textFields'] = {};
        for (const [k, v] of Object.entries(manualFields)) {
          textFields[k] = {
            text: v,
            provenance: {
              sourceKind: 'local_manual',
              sourceLabel: manualLabel,
            },
          };
        }
        return {
          svtId,
          textFields,
          voiceTranscripts: {},
          activeSources: Object.keys(manualFields).length
            ? [
                {
                  id: 'local_manual',
                  kind: 'local_manual',
                  label: manualLabel,
                  modules: ['basicAndSkills'],
                },
              ]
            : [],
          manualFields,
          override: cfg.displayPreference.servantOverrides[String(svtId)],
        };
      }
      return invoke<ResolvedServantLocalization>('fgaa_wiki_loc_resolve_servant', { svtId });
    },
    async resolveEntity(kind, id) {
      if (!isTauri()) {
        const manualAll = readFallbackManualMap();
        const manualFields = manualAll[`${kind}:${id}`] ?? {};
        const manualLabel = i18n.isInitialized
          ? i18n.t('voiceAsr.provenance.localManual', {
              ns: 'fgaa',
              defaultValue: 'Local Manual Revision',
            })
          : 'Local Manual Revision';
        const textFields: ResolvedEntityLocalization['textFields'] = {};
        for (const [k, v] of Object.entries(manualFields)) {
          textFields[k] = {
            text: v,
            provenance: { sourceKind: 'local_manual', sourceLabel: manualLabel },
          };
        }
        return { kind, id, textFields, activeSources: [], manualFields };
      }
      return invoke<ResolvedEntityLocalization>('fgaa_wiki_loc_resolve_entity', { kind, id });
    },
    async setServantOverride(svtId, override) {
      if (!isTauri()) {
        const cfg = readFallbackConfig();
        cfg.displayPreference.servantOverrides[String(svtId)] = override;
        safeStorageSet(FALLBACK_CONFIG_KEY, JSON.stringify(cfg));
        return cfg;
      }
      return invoke<WikiLocalizationConfigDocument>('fgaa_wiki_loc_set_servant_override', {
        svtId,
        override,
      });
    },
    async saveManualField(params) {
      if (!isTauri()) {
        const manualAll = readFallbackManualMap();
        const bucketKey = `${params.kind}:${params.id}`;
        const nextBucket = { ...(manualAll[bucketKey] ?? {}) };
        if (params.text === null || params.text.trim() === '') {
          delete nextBucket[params.fieldKey];
        } else {
          nextBucket[params.fieldKey] = params.text;
        }
        manualAll[bucketKey] = nextBucket;
        safeStorageSet(FALLBACK_MANUAL_KEY, JSON.stringify(manualAll));
        return this.resolveServant(params.id);
      }
      return invoke<ResolvedServantLocalization>('fgaa_wiki_loc_save_manual_field', params);
    },
    async importSinglePack(params) {
      if (!isTauri()) return requireHost('importSingleServantPack');
      return invoke<SingleServantPackRecord>('fgaa_wiki_loc_import_single_pack', params);
    },
    async removeSinglePack(packId) {
      if (!isTauri()) {
        const cfg = readFallbackConfig();
        const prevLen = cfg.singlePacks.length;
        cfg.singlePacks = cfg.singlePacks.filter((p) => p.packId !== packId);
        safeStorageSet(FALLBACK_CONFIG_KEY, JSON.stringify(cfg));
        return { removed: cfg.singlePacks.length < prevLen };
      }
      return invoke<{ removed: boolean }>('fgaa_wiki_loc_remove_single_pack', { packId });
    },
    async subscribeRepo(params) {
      if (!isTauri()) return requireHost('subscribeLocalizationRepo');
      return invoke<LocalizationRepoSyncResult>('fgaa_wiki_loc_subscribe_repo', params);
    },
    async updateSubscription(params) {
      if (!isTauri()) return requireHost('updateLocalizationSubscription');
      return invoke<LocalizationRepoSubscriptionRecord>('fgaa_wiki_loc_update_subscription', params);
    },
    async unsubscribeRepo(subId) {
      if (!isTauri()) {
        const cfg = readFallbackConfig();
        const prevLen = cfg.subscriptions.length;
        cfg.subscriptions = cfg.subscriptions.filter((s) => s.id !== subId);
        safeStorageSet(FALLBACK_CONFIG_KEY, JSON.stringify(cfg));
        return { removed: cfg.subscriptions.length < prevLen };
      }
      return invoke<{ removed: boolean }>('fgaa_wiki_loc_unsubscribe_repo', { subId });
    },
    async syncRepo(params) {
      if (!isTauri()) return requireHost('syncLocalizationRepo');
      return invoke<LocalizationRepoSyncResult>('fgaa_wiki_loc_sync_repo', params);
    },
    async syncAllRepos(params) {
      if (!isTauri()) {
        return {
          trigger: params.trigger,
          skippedReason: 'browser_mode',
          checkedCount: 0,
          updatedRepos: 0,
          pendingNotificationRepos: 0,
          totalAddedServants: 0,
          totalUpdatedServants: 0,
          totalRemovedServants: 0,
          totalConflicts: 0,
          results: [],
          checkedAt: new Date().toISOString(),
        };
      }
      return invoke<LocalizationBatchSyncSummary>('fgaa_wiki_loc_sync_all_repos', params);
    },
    async buildServantPack(params) {
      if (!isTauri()) return requireHost('buildServantLocalizationPack');
      return invoke<BuiltServantLocalizationPack>('fgaa_wiki_loc_build_servant_pack', params);
    },
    async exportRepoBundle(params) {
      if (!isTauri()) return requireHost('exportLocalizationRepoBundle');
      return invoke<ExportBundleResult>('fgaa_wiki_loc_export_repo_bundle', params);
    },
  };
}

const defaultAdapter = createTauriWikiLocAdapter();
let activeAdapter: WikiLocBridgeAdapter = defaultAdapter;

export function setWikiLocBridgeAdapter(adapter: WikiLocBridgeAdapter | null): void {
  activeAdapter = adapter ?? defaultAdapter;
}

export function getWikiLocBridgeAdapter(): WikiLocBridgeAdapter {
  return activeAdapter;
}

// 16 locked IPC command wrappers
export const getWikiLocConfig = () => activeAdapter.getConfig();
export const saveWikiLocConfig = (config: WikiLocalizationConfigDocument) =>
  activeAdapter.saveConfig(config);
export const getWikiLocMergedIndex = () => activeAdapter.getMergedIndex();
export const resolveServantLocalization = (svtId: number) => activeAdapter.resolveServant(svtId);
export const resolveEntityLocalization = (kind: LocalizationEntityKind, id: number) =>
  activeAdapter.resolveEntity(kind, id);
export const setServantLocOverride = (svtId: number, override: ServantLocalizationOverride) =>
  activeAdapter.setServantOverride(svtId, override);
export const saveWikiLocManualField = (
  kind: LocalizationManualEntityKind,
  id: number,
  fieldKey: string,
  text: string | null,
) => activeAdapter.saveManualField({ kind, id, fieldKey, text });
export const importSingleServantPack = (
  params: Parameters<WikiLocBridgeAdapter['importSinglePack']>[0],
) => activeAdapter.importSinglePack(params);
export const removeSingleServantPack = (packId: string) => activeAdapter.removeSinglePack(packId);
export const subscribeLocalizationRepo = (
  params: Parameters<WikiLocBridgeAdapter['subscribeRepo']>[0],
) => activeAdapter.subscribeRepo(params);
export const updateLocalizationSubscription = (
  subId: string,
  patch: UpdateLocalizationSubscriptionPatch,
) => activeAdapter.updateSubscription({ subId, patch });
export const unsubscribeLocalizationRepo = (subId: string) =>
  activeAdapter.unsubscribeRepo(subId);
export const syncLocalizationRepo = (params: Parameters<WikiLocBridgeAdapter['syncRepo']>[0]) =>
  activeAdapter.syncRepo(params);
export const syncAllLocalizationRepos = (
  params: Parameters<WikiLocBridgeAdapter['syncAllRepos']>[0],
) => activeAdapter.syncAllRepos(params);
export const buildServantLocalizationPack = (
  params: Parameters<WikiLocBridgeAdapter['buildServantPack']>[0],
) => activeAdapter.buildServantPack(params);
export const exportLocalizationRepoBundle = (
  params: Parameters<WikiLocBridgeAdapter['exportRepoBundle']>[0],
) => activeAdapter.exportRepoBundle(params);

// Network & Android Wi-Fi detection helper for §4.3 #3
interface NetworkInformationLike {
  type?: string;
  saveData?: boolean;
}

export function detectMeteredOrCellularNetwork(): boolean {
  try {
    if (typeof navigator === 'undefined') return false;
    const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
    if (!conn) return false;
    if (conn.saveData) return true;
    const t = (conn.type ?? '').toLowerCase();
    return t === 'cellular' || t === 'wimax';
  } catch {
    return false;
  }
}

export function isAndroidRuntime(): boolean {
  return typeof window !== 'undefined' && '__FGAA_ANDROID__' in window;
}

// Startup delayed sync (15s after boot/index load) & Post-Chaldea sync scheduler (§4.3)
const STARTUP_SYNC_DELAY_MS = 15_000;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let startupScheduled = false;
let startupManagedExternally = false;

export function setLocalizationStartupSyncManagedExternally(managed: boolean): void {
  startupManagedExternally = managed;
  if (managed && startupTimer !== null) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
}

export function isLocalizationStartupSyncManagedExternally(): boolean {
  return startupManagedExternally;
}

export function resetLocalizationSyncSchedulersForTests(): void {
  if (startupTimer !== null) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  startupScheduled = false;
  startupManagedExternally = false;
}

export function scheduleStartupLocalizationSync(options?: {
  delayMs?: number;
  onCompleted?: (summary: LocalizationBatchSyncSummary) => void;
  isMeteredOrCellular?: boolean;
  isAndroid?: boolean;
}): boolean {
  if (startupManagedExternally || startupScheduled) return false;
  startupScheduled = true;
  const delayMs = options?.delayMs ?? STARTUP_SYNC_DELAY_MS;
  startupTimer = setTimeout(() => {
    startupTimer = null;
    void (async () => {
      try {
        const cfg = await getWikiLocConfig();
        if (!cfg.globalAutoUpdate.enabled || !cfg.globalAutoUpdate.checkOnStartup) return;
        if (cfg.subscriptions.filter((s) => s.enabled).length === 0) return;
        const metered = options?.isMeteredOrCellular ?? detectMeteredOrCellularNetwork();
        const android = options?.isAndroid ?? isAndroidRuntime();
        if (android && cfg.globalAutoUpdate.androidWifiOnly && metered) {
          return;
        }
        const summary = await syncAllLocalizationRepos({
          trigger: 'startup',
          isMeteredOrCellular: metered,
        });
        options?.onCompleted?.(summary);
      } catch {
        // Silent background failure — offline resilient (§4.3 #4)
      }
    })();
  }, delayMs);
  return true;
}

export async function triggerPostChaldeaSyncLocalizationCheck(options?: {
  onCompleted?: (summary: LocalizationBatchSyncSummary) => void;
  isMeteredOrCellular?: boolean;
  isAndroid?: boolean;
}): Promise<LocalizationBatchSyncSummary | null> {
  try {
    const cfg = await getWikiLocConfig();
    if (!cfg.globalAutoUpdate.enabled || !cfg.globalAutoUpdate.checkAfterChaldeaSync) {
      return null;
    }
    if (cfg.subscriptions.filter((s) => s.enabled).length === 0) {
      return null;
    }
    const metered = options?.isMeteredOrCellular ?? detectMeteredOrCellularNetwork();
    const android = options?.isAndroid ?? isAndroidRuntime();
    if (android && cfg.globalAutoUpdate.androidWifiOnly && metered) {
      return null;
    }
    const summary = await syncAllLocalizationRepos({
      trigger: 'post_chaldea_sync',
      isMeteredOrCellular: metered,
    });
    options?.onCompleted?.(summary);
    return summary;
  } catch {
    return null;
  }
}

// Pure helpers for pack inspection & Discussions titles (§4.1 #3)
export function countServantPackFields(pack: ServantLocalizationPack): {
  skillFields: number;
  loreFields: number;
  voiceJpLines: number;
  voiceZhLines: number;
  hasBondCe: boolean;
} {
  let skillFields = 0;
  let loreFields = 0;
  let voiceZhLines = 0;
  for (const key of Object.keys(pack.textFields ?? {})) {
    if (key.startsWith('lore:')) loreFields += 1;
    else if (key.startsWith('voice:')) voiceZhLines += 1;
    else skillFields += 1;
  }
  const voiceJpLines = Object.keys(pack.voiceTranscripts ?? {}).length;
  const hasBondCe = Boolean(
    pack.relatedEntities?.some((e) => e.kind === 'craftEssence'),
  );
  return { skillFields, loreFields, voiceJpLines, voiceZhLines, hasBondCe };
}

export function buildServantLocalizationDiscussionTitle(params: {
  collectionNo?: number;
  svtId: number;
  nameCn?: string;
  nameJp?: string;
  modules: LocalizationModule[];
}): string {
  const noPart =
    params.collectionNo && params.collectionNo > 0
      ? `No.${params.collectionNo}`
      : `ID.${params.svtId}`;
  const modTags =
    params.modules.length > 0
      ? params.modules.map((m) => formatLocalizationModuleShortTag(m, 'zh-CN')).join('/')
      : '汉化';
  const primary = params.nameCn?.trim() || params.nameJp?.trim() || `Servant ${params.svtId}`;
  const jpSuffix =
    params.nameJp?.trim() && params.nameJp.trim() !== primary ? ` (${params.nameJp.trim()})` : '';
  return `[汉化][${noPart}][${modTags}] ${primary}${jpSuffix}`;
}

export function buildLocalizationRepoDiscussionTitle(params: {
  displayName: string;
  targetLocale?: 'zh-CN' | 'zh-TW' | string;
  servantCount: number;
}): string {
  const localeLabel = params.targetLocale === 'zh-TW' ? '繁中' : '简中';
  return `[汉化仓][${localeLabel}][${params.servantCount}骑] ${params.displayName.trim()}`;
}

export function parseServantLocalizationPackJson(rawJson: string): ServantLocalizationPack {
  const parsed = JSON.parse(rawJson) as Partial<ServantLocalizationPack>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.kind !== 'fgaa.servantLocalizationPack' ||
    parsed.schemaVersion !== 1 ||
    !parsed.servant ||
    typeof parsed.servant.svtId !== 'number' ||
    !parsed.meta
  ) {
    throw new Error('Invalid ServantLocalizationPack JSON (expected kind="fgaa.servantLocalizationPack", schemaVersion=1)');
  }
  return parsed as ServantLocalizationPack;
}

const LOC_MODULE_KEYWORDS: Record<LocalizationModule, string[]> = {
  basicAndSkills: ['技', '技能', 'basicandskills', 'skill'],
  bondLore: ['绊', '羁绊', 'bondlore', 'lore'],
  voiceTranscriptsJp: ['语jp', '语音jp', 'voicetranscriptsjp', 'asr'],
  voiceTranslationsZh: ['语cn', '语音cn', 'voicetranslationszh', '语音译文'],
};

export function matchesLocalizationFilters(
  item: UgcDiscussionSummary,
  typeFilter: 'all' | 'single_pack' | 'repo',
  moduleFilter: LocalizationModule | null,
): boolean {
  const isRepo = item.isRepoReference || item.itemType === 'localization_repo';
  if (typeFilter === 'repo' && !isRepo) return false;
  if (typeFilter === 'single_pack' && isRepo) return false;
  if (!moduleFilter) return true;

  const meta = item.meta as {
    modules?: LocalizationModule[];
    moduleCoverage?: LocalizationModule[];
  } | null;
  if (meta && typeof meta === 'object') {
    if (Array.isArray(meta.modules) && meta.modules.includes(moduleFilter)) return true;
    if (Array.isArray(meta.moduleCoverage) && meta.moduleCoverage.includes(moduleFilter)) return true;
  }
  const hay = `${item.title} ${item.tags.join(' ')}`.toLowerCase();
  return LOC_MODULE_KEYWORDS[moduleFilter].some((kw) => hay.includes(kw));
}
