import type { ExportBundleResult, GitHubRepoRef } from '../../ugc/types';

export type { ExportBundleResult };

export type LocalizationModule =
  | 'basicAndSkills'
  | 'bondLore'
  | 'voiceTranscriptsJp'
  | 'voiceTranslationsZh';

export const ALL_LOCALIZATION_MODULES: readonly LocalizationModule[] = [
  'basicAndSkills',
  'bondLore',
  'voiceTranscriptsJp',
  'voiceTranslationsZh',
] as const;

export type LocalizationQuality =
  | 'human_proofread'
  | 'ai_with_proofread'
  | 'ai_generated'
  | 'asr_raw';

export type LocalizationAutoUpdatePolicy =
  | 'auto_apply_safe'
  | 'notify_only'
  | 'manual_only';

export type LocalizationSyncScope =
  | 'all_servants'
  | 'missing_official_only'
  | 'selected_servants';

export type LocalizationTargetLocale = 'zh-CN' | 'zh-TW';

export type LocalizationEntityKind =
  | 'craftEssence'
  | 'commandCode'
  | 'mysticCode'
  | 'item';

export type LocalizationManualEntityKind = 'servant' | LocalizationEntityKind;

export interface LocalizedTextRichEntry {
  text: string;
  sourceTextSha256?: string;
  quality?: LocalizationQuality;
  model?: string;
  updatedAt?: string;
}

export type LocalizedTextValue = string | LocalizedTextRichEntry;

export type VoiceTranscriptOrigin =
  | 'human_proofread'
  | 'asr_kotoba'
  | 'asr_small'
  | 'asr_other';

export interface CommunityVoiceTranscriptEntry {
  voiceIds?: string[];
  audioContentSha256?: string;
  textJp: string;
  origin: VoiceTranscriptOrigin;
  modelVersion?: string;
  unreliable?: boolean;
  notes?: string;
  updatedAt?: string;
}

export interface RelatedEntityLocalizationPatch {
  kind: LocalizationEntityKind;
  id: number;
  nameJp?: string;
  nameCn?: string;
  textFields: Record<string, LocalizedTextValue>;
}

export interface ServantLocalizationPack {
  schemaVersion: 1;
  kind: 'fgaa.servantLocalizationPack';
  servant: {
    svtId: number;
    collectionNo?: number;
    nameJp?: string;
    nameCn?: string;
  };
  meta: {
    title?: string;
    description?: string;
    targetLocale: LocalizationTargetLocale;
    sourceRegion?: 'jp' | 'cn' | 'tw' | 'na' | 'kr';
    modules: LocalizationModule[];
    quality: LocalizationQuality;
    translatorModel?: string | null;
    asrModel?: string | null;
    author?: string | null;
    contributors?: string[];
    license?: string | null;
    chaldeaDataVersion?: string | null;
    updatedAt: string;
  };
  textFields?: Record<string, LocalizedTextValue>;
  voiceTranscripts?: Record<string, CommunityVoiceTranscriptEntry>;
  relatedEntities?: RelatedEntityLocalizationPatch[];
}

export interface LocalizationRepoServantIndexItem {
  svtId: number;
  collectionNo?: number;
  nameJp?: string;
  nameCn?: string;
  path: string;
  modules: LocalizationModule[];
  quality: LocalizationQuality;
  updatedAt: string;
  counts?: {
    skillFields?: number;
    loreFields?: number;
    voiceJpLines?: number;
    voiceZhLines?: number;
  };
  sha256?: string;
}

export interface LocalizationRepoEntityIndexItem {
  kind: LocalizationEntityKind;
  id: number;
  nameCn?: string;
  path: string;
  quality: LocalizationQuality;
  updatedAt: string;
  sha256?: string;
}

export interface LocalizationRepoManifest {
  schemaVersion: 1;
  kind: 'fgaa.localizationRepo';
  id: string;
  name: string;
  description: string;
  targetLocale: LocalizationTargetLocale;
  defaultRegion?: 'jp' | 'cn' | 'tw' | 'na' | 'kr';
  maintainers?: string[];
  license?: string;
  tags?: string[];
  autoSyncRecommended?: boolean;
  updatedAt: string;
  servants: LocalizationRepoServantIndexItem[];
  entities?: LocalizationRepoEntityIndexItem[];
}

export interface FieldProvenance {
  sourceKind:
    | 'upstream'
    | 'local_manual'
    | 'local_ai'
    | 'local_asr'
    | 'single_pack'
    | 'subscription';
  sourceId?: string;
  sourceLabel: string;
  quality?: LocalizationQuality;
  origin?: string;
  author?: string | null;
  model?: string | null;
  originUrl?: string | null;
  updatedAt?: string | null;
}

export interface ResolvedTextField {
  text: string;
  provenance: FieldProvenance;
  stale?: boolean;
  sourceTextSha256?: string;
}

export interface ResolvedVoiceTranscriptAlternative {
  textJp: string;
  origin: string;
  sourceLabel: string;
  sourceId: string;
  author?: string | null;
  updatedAt?: string | null;
}

export interface ResolvedVoiceTranscript {
  textJp: string;
  provenance: FieldProvenance;
  origin: VoiceTranscriptOrigin;
  voiceIds?: string[];
  audioContentSha256?: string;
  unreliable?: boolean;
  notes?: string;
  alternatives?: ResolvedVoiceTranscriptAlternative[];
}

export interface ServantLocalizationOverride {
  enabled?: boolean;
  pinnedPackId?: string | null;
  preferLocalAi?: boolean;
}

export interface ResolvedServantActiveSource {
  id: string;
  kind: 'single_pack' | 'subscription' | 'local_ai' | 'local_manual' | 'local_asr';
  label: string;
  quality?: LocalizationQuality;
  originUrl?: string | null;
  modules: LocalizationModule[];
}

export interface ResolvedServantLocalization {
  svtId: number;
  textFields: Record<string, ResolvedTextField>;
  voiceTranscripts: Record<string, ResolvedVoiceTranscript>;
  activeSources: ResolvedServantActiveSource[];
  manualFields: Record<string, string>;
  override?: ServantLocalizationOverride;
}

export interface ResolvedEntityLocalization {
  kind: LocalizationEntityKind;
  id: number;
  textFields: Record<string, ResolvedTextField>;
  activeSources: ResolvedServantActiveSource[];
  manualFields: Record<string, string>;
}

export interface TrackedLocalizationFileRecord {
  svtId?: number;
  entityKind?: string;
  entityId?: number;
  blobSha: string;
  contentSha256: string;
  updatedAt: string;
}

export interface LocalizationRepoSubscriptionRecord {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  priority: number;
  repoRef: GitHubRepoRef;
  discussionUrl?: string | null;
  targetLocale: LocalizationTargetLocale;
  enabledModules: LocalizationModule[];
  syncScope: LocalizationSyncScope;
  selectedServantIds?: number[];
  autoUpdatePolicy: LocalizationAutoUpdatePolicy;
  tracking: {
    lastCommitSha: string | null;
    lastTreeSha: string | null;
    subtreeFingerprint: string | null;
    etag: string | null;
    lastCheckedAt: string | null;
    lastSyncedAt: string | null;
    lastError: string | null;
    nextRetryAfter?: string | null;
    trackedFiles: Record<string, TrackedLocalizationFileRecord>;
  };
  stats: {
    servantCount: number;
    entityCount: number;
    lastBatchAdded: number;
    lastBatchUpdated: number;
    lastBatchRemoved: number;
  };
}

export interface SingleServantPackRecord {
  packId: string;
  svtId: number;
  collectionNo?: number;
  servantName: string;
  title: string;
  enabled: boolean;
  enabledModules: LocalizationModule[];
  quality: LocalizationQuality;
  author: string | null;
  sourceKind: 'discussion' | 'local_import';
  originUrl: string | null;
  contentSha256: string;
  installedAt: string;
}

export interface WikiLocalizationConfigDocument {
  version: 1;
  globalAutoUpdate: {
    enabled: boolean;
    checkOnStartup: boolean;
    checkAfterChaldeaSync: boolean;
    minIntervalHours: number;
    androidWifiOnly: boolean;
  };
  displayPreference: {
    defaultTextPriority: 'community_first' | 'local_ai_first';
    defaultVoiceJpPriority: 'community_proofread_first' | 'local_asr_first';
    servantOverrides: Record<string, ServantLocalizationOverride>;
  };
  subscriptions: LocalizationRepoSubscriptionRecord[];
  singlePacks: SingleServantPackRecord[];
}

export interface WikiLocalizationMergedIndexEntry {
  modules: LocalizationModule[];
  sourceLabels: string[];
  nameCn?: string | null;
  hasVoiceJp: boolean;
  hasZh: boolean;
}

export interface WikiLocalizationMergedIndex {
  updatedAt: string;
  servants: Record<string, WikiLocalizationMergedIndexEntry>;
}

export interface LocalizationSyncConflictItem {
  svtId: number;
  fieldKey: string;
  kind: 'text' | 'voice_jp';
  localText?: string;
  remoteText?: string;
  sourceLabel?: string;
}

export interface LocalizationRepoSyncResult {
  subscription: LocalizationRepoSubscriptionRecord;
  notModified: boolean;
  hasUpdates: boolean;
  pendingApproval?: boolean;
  commitSha: string | null;
  addedServantIds: number[];
  updatedServantIds: number[];
  removedServantIds: number[];
  fetchedFiles: number;
  conflicts: LocalizationSyncConflictItem[];
  warnings: string[];
  error?: string | null;
}

export interface LocalizationBatchSyncSummary {
  trigger: 'manual' | 'startup' | 'post_chaldea_sync';
  skippedReason?: string | null;
  checkedCount: number;
  updatedRepos: number;
  pendingNotificationRepos: number;
  totalAddedServants: number;
  totalUpdatedServants: number;
  totalRemovedServants: number;
  totalConflicts: number;
  results: LocalizationRepoSyncResult[];
  checkedAt: string;
}

export interface BuiltServantLocalizationPack {
  pack: ServantLocalizationPack;
  byteLength: number;
  counts: {
    skillFields: number;
    loreFields: number;
    voiceJpLines: number;
    voiceZhLines: number;
    relatedEntityCount: number;
  };
  sanitizedWarnings: string[];
}

export interface SinglePackSourceMetaInput {
  sourceKind: 'discussion' | 'local_import';
  originUrl?: string | null;
  author?: string | null;
  title?: string | null;
}

export interface SubscribeLocalizationRepoOptions {
  name?: string;
  description?: string;
  targetLocale?: LocalizationTargetLocale;
  enabledModules?: LocalizationModule[];
  syncScope?: LocalizationSyncScope;
  selectedServantIds?: number[];
  autoUpdatePolicy?: LocalizationAutoUpdatePolicy;
}

export interface UpdateLocalizationSubscriptionPatch {
  name?: string;
  enabled?: boolean;
  priority?: number;
  enabledModules?: LocalizationModule[];
  syncScope?: LocalizationSyncScope;
  selectedServantIds?: number[];
  autoUpdatePolicy?: LocalizationAutoUpdatePolicy;
}

export interface BuildServantPackMetaOverrides {
  title?: string;
  description?: string;
  targetLocale?: LocalizationTargetLocale;
  sourceRegion?: 'jp' | 'cn' | 'tw' | 'na' | 'kr';
  author?: string | null;
  license?: string | null;
}

export interface ExportLocalizationRepoMetaInput {
  id?: string;
  name: string;
  description?: string;
  targetLocale?: LocalizationTargetLocale;
  defaultRegion?: 'jp' | 'cn' | 'tw' | 'na' | 'kr';
  maintainers?: string[];
  license?: string;
  tags?: string[];
  quality?: LocalizationQuality;
}
