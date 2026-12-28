import type { BattleEntry, FgaConfig } from '../battleLibrary';
import type { LocalizationModule, LocalizationQuality } from '../chaldea/localization/types';
import type {
  NavCollectionIndex,
  OnlineNavigationPackMeta,
} from '../navigation/types';
import type { UgcTelemetrySummary } from '../telemetry/types';

export type { OnlineNavigationPackMeta, UgcTelemetrySummary };

export type UgcRegion = 'cn' | 'jp' | 'tw' | 'na' | 'kr';

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  ref: string | null;
  subpath: string;
  canonicalUrl: string;
}

export type UgcExpectedRepoKind =
  | 'party_collection'
  | 'ai_skill_single'
  | 'ai_skill_directory'
  | 'wiki_localization_repo'
  | 'navigation_pack_collection';

export type UgcStorageManifest =
  | {
      mode: 'inline';
      revision: number;
      sha256: string;
      byteLength: number;
    }
  | {
      mode: 'compressedInline';
      revision: number;
      sha256: string;
      compression: 'gzip';
      encoding: 'base64';
      byteLength: number;
      compressedByteLength: number;
    }
  | {
      mode: 'compressedComments';
      revision: number;
      sha256: string;
      compression: 'gzip';
      encoding: 'base64';
      byteLength: number;
      compressedByteLength: number;
      parts: Array<{
        index: number;
        commentId: string;
        byteLength: number;
        sha256: string;
      }>;
    }
  | {
      mode: 'attachment';
      revision: number;
      sha256: string;
      fileName: string;
      compression: 'none' | 'gzip' | 'zip';
      url: string;
    }
  | {
      mode: 'githubRepo';
      revision: number;
      repoRef: GitHubRepoRef;
      expectedKind: UgcExpectedRepoKind;
    };

export interface UgcSourceConfig {
  id: string;
  displayName: string;
  url: string;
  owner: string;
  repo: string;
  partyCategory: string;
  skillCategory: string;
  localizationCategory?: string;
  navigationCategory?: string;
  enabled: boolean;
  readonly: boolean;
}

export interface UgcSettings {
  schemaVersion: 1;
  useToken: boolean;
  proxyOverride: string | null;
  effectiveProxy: string | null;
  sources: UgcSourceConfig[];
}

export interface UgcTokenStatus {
  configured: boolean;
  enabled: boolean;
  login: string | null;
  tokenHint: string | null;
  backend: string;
}

export interface UgcTestSourceResult {
  ok: boolean;
  mode: 'graphql' | 'public_html';
  message: string;
  categoryFound: boolean;
}

export type UgcDiscussionKind = 'party' | 'skill' | 'localization' | 'navigation';
export type UgcMarkerKind =
  | 'party'
  | 'collection'
  | 'skill'
  | 'servant_localization'
  | 'localization_repo'
  | 'navigation_pack';

export interface OnlineServantLocalizationMeta {
  schemaVersion: 1;
  kind: 'fgaa.onlineServantLocalization';
  svtId: number;
  collectionNo: number;
  nameJp: string;
  nameCn: string;
  targetLocale: 'zh-CN' | 'zh-TW';
  modules: LocalizationModule[];
  quality: LocalizationQuality;
  counts: {
    skillFields: number;
    loreFields: number;
    voiceJpLines: number;
    voiceZhLines: number;
    hasBondCe: boolean;
  };
  translatorModel?: string | null;
  asrModel?: string | null;
  chaldeaDataVersion?: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface OnlineLocalizationRepoMeta {
  schemaVersion: 1;
  kind: 'fgaa.onlineLocalizationRepo';
  id: string;
  displayName: string;
  description: string;
  targetLocale: 'zh-CN' | 'zh-TW';
  servantCount: number;
  entityCount?: number;
  moduleCoverage: LocalizationModule[];
  isRepoSubscription: true;
  previewServants: Array<{
    svtId: number;
    collectionNo?: number;
    nameCn: string;
    modules: LocalizationModule[];
  }>;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export type UgcVerificationProfile =
  | 'fast_0.9'
  | 'standard_0.9'
  | 'exhaustive_0.9';

export interface UgcAssumedRequirements {
  classBoardMin: Record<string, number>;
  grandBoardMin: number;
  usesCritLuck: boolean;
  requiresOrderChange: boolean;
}

export interface UgcSimulationProof {
  profile: UgcVerificationProfile;
  sampleCount: number;
  passRate: number;
  execSafePassRate: number;
  assumedRequirements: UgcAssumedRequirements;
  planFingerprint: string;
  proofDigest: string;
}

export interface UgcVerificationWaiver {
  reason: 'unsupported_mechanic';
  note?: string;
}

export interface UgcVerificationMeta {
  schemaVersion: 1;
  chaldeaDataVersion: string;
  capabilityVersion: string;
  simulationProof?: UgcSimulationProof | null;
  waiver?: UgcVerificationWaiver | null;
  telemetrySummary?: UgcTelemetrySummary | null;
}

export type LocalVerificationStatus =
  | 'none'
  | 'unverified_claim'
  | 'waived_unverified'
  | 'verified'
  | 'fits_my_box'
  | 'mismatch'
  | 'stale';

export interface LocalVerificationVerdict {
  status: LocalVerificationStatus;
  verifiedAt: string;
  claimedPassRate?: number | null;
  claimedExecSafePassRate?: number | null;
  actualPassRate?: number | null;
  actualExecSafePassRate?: number | null;
  boxPassRate?: number | null;
  mismatchReasons: string[];
  chaldeaDataVersion?: string | null;
  claimedChaldeaDataVersion?: string | null;
  cachedKey: string;
}

export interface PublishVerificationGateResult {
  canPublish: boolean;
  mode: 'verified' | 'waived' | 'blocked';
  blockReason?: 'not_verified' | 'pass_rate_zero' | 'invalid_config';
  verificationMeta?: UgcVerificationMeta | null;
}

export type PartyBoxFitTier =
  | 'ready'
  | 'buildable_or_support'
  | 'missing_core'
  | 'unknown';

export interface PartyBoxFitResult {
  tier: PartyBoxFitTier;
  missingServantIds: number[];
  missingCeIds: number[];
  upgradeableGaps: string[];
  supportCoverable: boolean;
  missingCount: number;
}

export type PlazaSortMode = 'box_smart' | 'default' | 'stability' | 'efficiency';

export interface PlazaFilterOptions {
  minPassRate95?: boolean;
  excludeCritLuck?: boolean;
  excludeMismatch?: boolean;
  hideWaivedUnverified?: boolean;
}

export interface RankedPlazaItem<T> {
  item: T;
  boxFit: PartyBoxFitResult;
  verificationStatus: LocalVerificationStatus;
  verification: UgcVerificationMeta | null;
  verdict: LocalVerificationVerdict | null;
  effectivePassRate: number | null;
  medianDurationSec: number | null;
  supportHitRate: number | null;
  amortizedSupportCostSec: number | null;
  effectiveDurationSec: number | null;
  usesCritLuck: boolean;
}

export interface OnlinePartyMeta {
  schemaVersion: 1;
  kind: 'fgaa.onlineParty';
  id: string;
  displayName: string;
  description: string;
  region: UgcRegion | null;
  questId?: number | null;
  questName?: string;
  tags: string[];
  servantIds: number[];
  craftEssenceIds: number[];
  hasConditionalBattle: boolean;
  telemetrySummary?: UgcTelemetrySummary | null;
  verification?: UgcVerificationMeta | null;
  createdAt: string;
  updatedAt: string;
}

export interface OnlinePartyCollectionMeta {
  schemaVersion: 1;
  kind: 'fgaa.onlinePartyCollection';
  id: string;
  displayName: string;
  description: string;
  region: UgcRegion | null;
  tags: string[];
  itemCount: number;
  isRepoSubscription: boolean;
  previewItems: Array<{
    title: string;
    questId?: number | null;
    servantIds?: number[];
    craftEssenceIds?: number[];
    verification?: UgcVerificationMeta | null;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface OnlineAiSkillMeta {
  schemaVersion: 1;
  kind: 'fgaa.onlineAiSkill';
  id: string;
  version: number;
  title: string;
  when: string;
  tools: string[];
  effects: string[];
  tags: string[];
  isRepoReference: boolean;
  repoEntryKind?: 'ai_skill_single' | 'ai_skill_directory';
  createdAt: string;
  updatedAt: string;
}

export interface PartyCollectionArchive {
  schemaVersion: 1;
  kind: 'fgaa.partyCollectionArchive';
  meta: {
    id: string;
    name: string;
    description: string;
    region: UgcRegion | null;
    tags: string[];
    exportedAt: string;
  };
  entries: Array<{
    id?: string;
    title?: string;
    data: FgaConfig;
  }>;
}

export interface UgcDiscussionSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  authorLogin: string;
  createdAt: string;
  updatedAt: string;
  categoryName: string;
  isMine: boolean;
  commentCount: number;
  itemType:
    | 'party'
    | 'collection'
    | 'skill'
    | 'servant_localization'
    | 'localization_repo'
    | 'navigation_pack'
    | 'navigation_collection'
    | 'unknown';
  region: string | null;
  tags: string[];
  isRepoReference: boolean;
  meta: unknown;
}

export interface UgcDiscussionListResult {
  mode: 'graphql' | 'public_html';
  sourceId: string;
  kind: UgcDiscussionKind;
  items: UgcDiscussionSummary[];
  hasNextPage: boolean;
  nextCursor: string | null;
  nextPage: number | null;
  totalCount: number | null;
}

export interface UgcLoadedDiscussion {
  mode: 'graphql' | 'public_html';
  kind: UgcDiscussionKind;
  id: string;
  number: number;
  title: string;
  url: string;
  authorLogin: string;
  createdAt: string;
  updatedAt: string;
  introduction: string;
  marker: UgcMarkerKind;
  meta: unknown;
  manifest: UgcStorageManifest;
  payload: unknown | null;
  repoRef: GitHubRepoRef | null;
  expectedRepoKind: UgcExpectedRepoKind | null;
  isSubscribable: boolean;
}

export interface UgcPublishPayload {
  marker: UgcMarkerKind;
  meta: unknown;
  data?: unknown | null;
  repoRef?: GitHubRepoRef | null;
  expectedRepoKind?: UgcExpectedRepoKind | null;
}

export interface UgcPublishResult {
  discussionId: string;
  number: number;
  url: string;
  storageMode: UgcStorageManifest['mode'];
  commentPartsCreated: number;
}

export interface UgcManualSubmission {
  title: string;
  body: string;
  storageMode: UgcStorageManifest['mode'];
  commentParts: string[];
  attachmentFileName: string | null;
  attachmentBase64: string | null;
  attachmentSha256: string | null;
  instructions: string;
}

export interface UgcDeleteDiscussionResult {
  deleted: boolean;
  message: string;
}

export interface GitHubRepoCollectionPreviewItem {
  path: string;
  title: string;
  notes?: string | null;
  tags: string[];
  servantIds?: number[];
  craftEssenceIds?: number[];
  verification?: UgcVerificationMeta | null;
}

export interface GitHubRepoCollectionSummary {
  discoveryMode: 'explicit_manifest' | 'auto_scan' | string;
  id: string;
  name: string;
  description: string;
  author: string | null;
  region: UgcRegion | null;
  tags: string[];
  itemCount: number;
  previewItems: GitHubRepoCollectionPreviewItem[];
  warnings: string[];
}

export interface GitHubRepoSkillInspectItem {
  subpath: string;
  rawId: string;
  qualifiedId: string;
  version: number;
  title: string;
  titleEn?: string | null;
  when: string;
  tools: string[];
  effects: string[];
  valid: boolean;
  validationErrors: string[];
  validationWarnings: string[];
  alreadyInstalled: boolean;
}

export interface GitHubRepoLocalizationPreviewServant {
  svtId: number;
  collectionNo?: number;
  nameJp?: string;
  nameCn?: string;
  modules: LocalizationModule[];
  quality?: LocalizationQuality;
}

export interface GitHubRepoLocalizationSummary {
  discoveryMode: 'explicit_manifest' | 'auto_scan' | string;
  id: string;
  name: string;
  description: string;
  targetLocale: 'zh-CN' | 'zh-TW' | string;
  maintainers?: string[];
  servantCount: number;
  entityCount?: number;
  moduleCoverage: LocalizationModule[];
  previewServants: GitHubRepoLocalizationPreviewServant[];
  warnings: string[];
}

export interface GitHubRepoInspectResult {
  repoRef: GitHubRepoRef;
  resolvedRef: string;
  commitSha: string;
  treeSha: string;
  subtreeFingerprint: string;
  detectedKind:
    | 'party_collection'
    | 'ai_skill_single'
    | 'ai_skill_directory'
    | 'wiki_localization_repo'
    | 'navigation_pack_collection'
    | string;
  collectionSummary: GitHubRepoCollectionSummary | null;
  skillItems: GitHubRepoSkillInspectItem[];
  localizationRepoSummary?: GitHubRepoLocalizationSummary | null;
  navigationCollectionIndex?: NavCollectionIndex | null;
  warnings: string[];
}

export interface FetchedGitHubCollectionItem {
  remotePath: string;
  title: string;
  notes?: string | null;
  tags: string[];
  remoteBlobSha: string;
  contentSha256: string;
  data: FgaConfig;
  verification?: UgcVerificationMeta | null;
}

export interface FetchedGitHubCollection {
  repoRef: GitHubRepoRef;
  resolvedRef: string;
  commitSha: string;
  treeSha: string;
  subtreeFingerprint: string;
  etag: string | null;
  discoveryMode: string;
  name: string;
  description: string;
  author: string | null;
  region: UgcRegion | null;
  tags: string[];
  items: FetchedGitHubCollectionItem[];
  warnings: string[];
}

export interface SubscribedPartyItemState {
  remotePath: string;
  entryId: string;
  remoteBlobSha: string;
  syncedContentSha256: string;
  detachedByUser?: boolean;
}

export interface PartyRepoSubscriptionState {
  repoRef: GitHubRepoRef;
  discussionUrl?: string | null;
  lastCommitSha: string | null;
  lastTreeSha: string | null;
  subtreeFingerprint: string | null;
  etag: string | null;
  lastCheckedAt: string | null;
  lastSyncedAt: string | null;
  trackedItems: Record<string, SubscribedPartyItemState>;
}

export interface BattleCollectionRecord {
  id: string;
  kind: 'local' | 'github_repo_subscription';
  name: string;
  description: string;
  region?: UgcRegion | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  entryIds: string[];
  originUrl?: string | null;
  subscription?: PartyRepoSubscriptionState;
}

export interface BattleCollectionsDocument {
  version: 1;
  revision: string;
  collections: BattleCollectionRecord[];
}

export interface CollectionDiffItem {
  remotePath: string;
  entryId: string | null;
  title: string;
  notes?: string | null;
  tags: string[];
  remoteBlobSha: string;
  contentSha256: string;
  data: FgaConfig;
}

export interface CollectionRemovedRemoteItem {
  remotePath: string;
  entryId: string;
  locallyModified: boolean;
  detachedByUser: boolean;
}

export interface CollectionUpdateCheckResult {
  collectionId: string;
  hasUpdates: boolean;
  notModified: boolean;
  commitSha: string;
  treeSha: string;
  subtreeFingerprint: string;
  etag: string | null;
  checkedAt: string;
  added: CollectionDiffItem[];
  updatedClean: CollectionDiffItem[];
  updatedConflict: CollectionDiffItem[];
  removedRemote: CollectionRemovedRemoteItem[];
  warnings: string[];
}

export type CollectionConflictResolution =
  | 'keep_local_detach'
  | 'overwrite_with_remote'
  | 'save_remote_as_copy';

export type CollectionRemovedResolution =
  | 'remove_from_collection_keep_local'
  | 'delete_local_if_unmodified';

export interface CollectionSyncApplyPlan {
  applyAddedPaths: string[];
  applyUpdatedCleanPaths: string[];
  conflictResolutions: Record<string, CollectionConflictResolution>;
  removedResolutions: Record<string, CollectionRemovedResolution>;
}

export interface ExportBundleEntryInput {
  id: string;
  title?: string | null;
  notes?: string | null;
  tags?: string[];
  data: FgaConfig;
  verification?: UgcVerificationMeta | null;
}

export interface ExportBundleResult {
  outputPath: string;
  mode: 'directory' | 'zip';
  fileCount: number;
  sanitizedWarnings: string[];
  zipBase64: string | null;
}

export interface ExternalSkillManifest {
  id: string;
  version: number;
  title: string;
  titleEn?: string;
  when: string;
  notWhen?: string;
  requires: string[];
  optional?: string[];
  produces: string[];
  tools: string[];
  effects: string[];
  outcomes: string[];
  maxToolCalls?: number;
}

export interface ExternalSkillPackageInput {
  manifest: ExternalSkillManifest;
  instructions: string;
  references?: Record<string, string>;
}

export interface ExternalSkillValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  unsupportedTools: string[];
}

export interface ExternalSkillRepoTracking {
  repoRef: GitHubRepoRef;
  discussionUrl?: string | null;
  lastCommitSha: string;
  lastTreeSha: string;
  subtreeFingerprint: string;
  etag: string | null;
  lastCheckedAt: string;
}

export type ExternalSkillSourceKind = 'github_repo' | 'discussion' | 'local_import';

export interface ExternalSkillRecord {
  qualifiedId: string;
  rawId: string;
  version: number;
  title: string;
  enabled: boolean;
  installedAt: string;
  updatedAt: string;
  packageDir: string;
  contentSha256: string;
  approvedTools: string[];
  approvedEffects: string[];
  sourceKind: ExternalSkillSourceKind;
  originUrl?: string | null;
  repoTracking?: ExternalSkillRepoTracking | null;
}

export interface ExternalSkillDetail {
  record: ExternalSkillRecord;
  pkg: ExternalSkillPackageInput;
  unsupportedTools: string[];
}

export interface FetchedGitHubSkill {
  repoRef: GitHubRepoRef;
  resolvedRef: string;
  commitSha: string;
  treeSha: string;
  subtreeFingerprint: string;
  etag: string | null;
  qualifiedId: string;
  rawId: string;
  contentSha256: string;
  pkg: ExternalSkillPackageInput;
  validation: ExternalSkillValidationResult;
}

export interface ExternalSkillUpdatePreview {
  qualifiedId: string;
  oldVersion: number;
  newVersion: number;
  oldCommitSha: string;
  newCommitSha: string;
  newTreeSha: string;
  newSubtreeFingerprint: string;
  newEtag: string | null;
  newContentSha256: string;
  addedTools: string[];
  removedTools: string[];
  addedEffects: string[];
  removedEffects: string[];
  unsupportedTools: string[];
  instructionsDiff: string;
  newPackage: ExternalSkillPackageInput;
}

export interface SkillUpdateCheckResult {
  qualifiedId: string;
  status: 'up_to_date' | 'update_available' | 'not_trackable' | 'error';
  hasUpdate: boolean;
  requiresPermissionReapproval: boolean;
  errorMessage: string | null;
  preview: ExternalSkillUpdatePreview | null;
}

export interface ExternalSkillSourceMetaInput {
  sourceKind: ExternalSkillSourceKind;
  namespace?: string | null;
  originUrl?: string | null;
  repoTracking?: ExternalSkillRepoTracking | null;
}

export interface BattleStoreBatchMergeOps {
  add?: Array<{ id?: string; data: FgaConfig }>;
  overwrite?: Array<{ id: string; data: FgaConfig }>;
  removeIds?: string[];
}

export interface BattleStoreBatchMergeResult {
  added: BattleEntry[];
  overwrittenIds: string[];
  removedIds: string[];
}
