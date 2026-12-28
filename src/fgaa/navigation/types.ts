import type { RouteCapabilityInfo } from '../ai/dailyAutomationManager';

export type NavRegion = 'cn' | 'jp' | 'na' | 'tw' | 'kr';

export type NavPackScopeKind = 'single_quest' | 'spot' | 'floor' | 'chapter' | 'event';

export type NavVerificationTier =
  | 'local_device_verified'
  | 'author_reported_device'
  | 'rules_replayed'
  | 'unverified';

export type NavCatalogEntryStatus =
  | 'ready_to_locate'
  | 'partial_start_only'
  | 'candidate_only'
  | 'expired'
  | 'incompatible';

export type NavRunnerKind =
  | 'graph_v1'
  | 'legacy_daily'
  | 'legacy_special'
  | 'legacy_event'
  | 'legacy_main';

export type NavSourcePriorityTier = 'user_pinned' | 'official' | 'community';

export type NavWideAnchor = 'left' | 'center' | 'right' | 'full' | 'gameArea';

export type NavStartNodeKind = 'terminal' | 'chapter_select' | 'map' | 'quest_list' | 'support' | string;

export interface NormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
  wideAnchor: NavWideAnchor;
  wideOffsetX?: number;
}

export interface NavEventWindow {
  eventId: string;
  eventInstanceId: string;
  eventNameAliases?: string[];
  openFromEpochMs: number;
  openUntilEpochMs: number;
  rerunOfEventId?: string | null;
}

export interface NavPackOrigin {
  kind: 'local_file' | 'ugc_discussion' | 'ugc_collection' | 'official_ota' | 'bundled' | string;
  ref?: string | null;
  url?: string | null;
  subscriptionId?: string | null;
}

export interface NavCatalogLeaseSummary {
  runId: string;
  pid: number;
  catalogRev: number;
  startedAtEpochMs: number;
}

export interface NavPackSummary {
  packId: string;
  packVersion: string;
  sha256: string;
  displayName: string;
  description?: string | null;
  author?: string | null;
  region: NavRegion | string;
  locale: string;
  scopeKind: NavPackScopeKind | string;
  sourceTier: 'official' | 'community' | string;
  origin: NavPackOrigin;
  enabled: boolean;
  compatible: boolean;
  incompatibilityReason?: string | null;
  installedAtEpochMs: number;
  questKeys: string[];
  packDir: string;
  webdavSynced: boolean;
  verificationTier?: NavVerificationTier;
  eventWindow?: NavEventWindow | null;
}

export interface NavCatalogWinningSource {
  priorityTier: NavSourcePriorityTier;
  packId: string;
  packVersion: string;
  packSha256?: string | null;
  packDir?: string | null;
}

export interface NavCatalogEntry {
  questKey: string;
  region: NavRegion | string;
  questId: number;
  phase: number;
  name: string;
  chapterOrEventId?: string | null;
  chapterOrEventName?: string | null;
  category: string;
  apCost: number;
  halfApAllowed: boolean;
  runnerKind: NavRunnerKind;
  status: NavCatalogEntryStatus;
  autoNavSupported: boolean;
  verifiedStarts: string[];
  estimatedActionsByStart: Record<string, number>;
  verificationTier: NavVerificationTier;
  localDeviceVerifiedAtEpochMs?: number | null;
  winningSource: NavCatalogWinningSource;
  eventWindow?: NavEventWindow | null;
  hasConflict: boolean;
  alternativePackIds: string[];
  missing?: string[];
  incompatibilityReason?: string | null;
}

export interface NavCatalogConflictCandidate {
  packId: string;
  packVersion: string;
  displayName?: string;
  sourceTier: 'official' | 'community' | string;
  verificationTier: NavVerificationTier;
  verifiedStarts: string[];
  sha256?: string;
}

export interface NavCatalogConflict {
  questKey: string;
  questName?: string;
  winningPackId: string;
  userPinnedPackId?: string | null;
  requiresUserChoice: boolean;
  candidatePackIds: string[];
  candidates?: NavCatalogConflictCandidate[];
}

export interface NavCatalogCoverageSummary {
  totalEntries: number;
  readyToLocateCount: number;
  partialStartOnlyCount: number;
  localDeviceVerifiedCount: number;
  authorReportedDeviceCount: number;
  rulesReplayedCount: number;
  expiredCount: number;
  conflictCount: number;
}

export interface NavigationCatalogSnapshot {
  schemaVersion: 1;
  catalogRev: number;
  generatedAtEpochMs: number;
  hostCapabilityVersion: number;
  otaVersion?: string | null;
  previousCatalogRev?: number | null;
  canRollback: boolean;
  activeLeases: NavCatalogLeaseSummary[];
  packs: NavPackSummary[];
  entries: NavCatalogEntry[];
  conflicts: NavCatalogConflict[];
  coverageSummary: NavCatalogCoverageSummary;
}

export interface NavPackValidationError {
  code: string;
  path?: string | null;
  message: string;
}

export interface NavPackCaseSummary {
  total: number;
  passed: number;
  failed: number;
  positivePassed: number;
  negativePassed: number;
}

export interface NavPackPreviewResult {
  valid: boolean;
  compatible: boolean;
  installable: boolean;
  packId?: string | null;
  packVersion?: string | null;
  displayName?: string | null;
  description?: string | null;
  author?: string | null;
  sha256: string;
  byteLength: number;
  region?: string | null;
  scopeKind?: string | null;
  questKeys: string[];
  statusByQuest: Record<string, NavCatalogEntryStatus>;
  verifiedStartsByQuest: Record<string, string[]>;
  verificationTier: NavVerificationTier;
  eventWindow?: NavEventWindow | null;
  caseSummary?: NavPackCaseSummary | null;
  errors: NavPackValidationError[];
  warnings: string[];
  webdavSynced: boolean;
}

export interface NavPackInstallResult {
  status: 'installed' | 'already_installed' | 'rejected';
  packId?: string | null;
  packVersion?: string | null;
  sha256?: string | null;
  reason?: string | null;
  message: string;
  errors: NavPackValidationError[];
  catalog?: NavigationCatalogSnapshot | null;
}

// ---------------------------------------------------------------------------
// Authoring Wizard & AI Tool Types (§6.2, §6.3, §8)
// ---------------------------------------------------------------------------

export interface NavAuthoringProjectSummary {
  projectId: string;
  name: string;
  region: NavRegion;
  entryMode: 'current_party' | 'chapter_batch';
  questKeys: string[];
  frameCount: number;
  createdAt: string;
  updatedAt: string;
  sanitized: boolean;
}

export interface NavAuthoringSeedCandidate {
  questKey: string;
  region: NavRegion | string;
  questId: number;
  phase: number;
  warId?: number | null;
  chapterName?: string | null;
  spotId?: string | null;
  sourceSpotId?: number | null;
  sourceMapId?: number | null;
  spotName?: string | null;
  spotPosition?: { x: number; y: number } | null;
  questTitle: string;
  baseAp: number;
  kind: string;
  repeatPolicy?: string | null;
  alreadyCoveredInCatalog: boolean;
  conflicts: string[];
  notes: string[];
}

export interface NavAuthoringSeedResult {
  dataSource: 'chaldea_local' | 'atlas_supplemented' | 'builtin_seed' | string;
  dataVersion: string;
  candidates: NavAuthoringSeedCandidate[];
}

export interface NavAuthoringOcrBox {
  id?: string;
  text: string;
  /** [x, y, width, height] in frame coordinates (1280x720 logical or frame pixels). */
  box: [number, number, number, number];
  confidence: number;
  ambiguous?: boolean;
  ambiguityReason?: string | null;
  evidenceId?: string | null;
}

export interface NavAuthoringManualAnnotation {
  id?: string;
  kind:
    | 'row_title'
    | 'row_ap'
    | 'spot_label'
    | 'landmark'
    | 'entry_anchor'
    | 'floor_switch'
    | 'privacy_mask'
    | string;
  label: string;
  box: [number, number, number, number];
  sourcePoint?: { x: number; y: number } | null;
}

export interface NavAuthoringFrame {
  frameId: string;
  imagePath?: string | null;
  previewDataUrl?: string | null;
  width: number;
  height: number;
  sceneHint: NavStartNodeKind;
  capturedAt?: string;
  sanitized: boolean;
  hasUnsanitizedPii?: boolean;
  textBoxes: NavAuthoringOcrBox[];
  manualAnnotations?: NavAuthoringManualAnnotation[];
  detectedLandmarks?: Array<{ id: string; label: string; box: [number, number, number, number]; confidence: number }>;
  detectedRows?: Array<{ rowIndex: number; title?: string; ap?: number | null; bounds: [number, number, number, number]; isFullyVisible: boolean }>;
  pageCandidates?: Array<{ sceneKind: NavStartNodeKind; confidence: number }>;
}

export interface NavAuthoringGap {
  code: string;
  severity: 'error' | 'warning' | 'info' | string;
  message: string;
  suggestedAction: string;
}

export interface NavAuthoringPrivacyIssue {
  frameId: string;
  code: string;
  box?: [number, number, number, number] | null;
  message: string;
}

export interface NavAuthoringGeometryFit {
  mode: 'landmark_first' | 'scale_translate_2pt' | string;
  anchorCount: number;
  maxResidualPx?: number | null;
  downgradedReason?: string | null;
}

export interface NavAuthoringEvidenceMatch {
  evidenceId: string;
  frameId: string;
  kind: string;
  label: string;
  box: [number, number, number, number];
  confidence: number;
  ambiguous?: boolean;
}

export interface NavAuthoringDraft {
  navPack: Record<string, unknown>;
  scenes: Record<string, Record<string, unknown>>;
  maps: Record<string, Record<string, unknown>>;
  targets: Record<string, Record<string, unknown>>;
  cases: {
    schemaVersion: 1;
    cases: Array<Record<string, unknown>>;
  };
  templates?: Array<{
    id: string;
    sourcePath: string;
    refGameAreaHeight: number;
    width: number;
    height: number;
    matchMode?: string;
  }>;
}

export interface NavAuthoringCalibrateResult {
  draft: NavAuthoringDraft;
  matchedEvidence: NavAuthoringEvidenceMatch[];
  geometryFit: NavAuthoringGeometryFit;
  gaps: NavAuthoringGap[];
  privacyIssues: NavAuthoringPrivacyIssue[];
  verifiedStarts: string[];
}

export interface NavAuthoringReplayCaseResult {
  caseId: string;
  kind: 'positive' | 'negative' | string;
  startNode: string;
  passed: boolean;
  outcome: 'complete' | 'stop' | string;
  stopReason?: string | null;
  emittedActions: number;
  steps: string[];
  failureMessage?: string | null;
}

export interface NavAuthoringReplayResult {
  passed: boolean;
  verifiedStarts: string[];
  caseResults: NavAuthoringReplayCaseResult[];
  uncoveredTransitions: string[];
  zeroMistakeVerified: boolean;
}

export interface NavAuthoringExportResult {
  ok: boolean;
  outputZipPath: string;
  sha256: string;
  byteLength: number;
  questKeys: string[];
  verifiedStartsByQuest: Record<string, string[]>;
  includedFiles: string[];
  missingGapsByQuest: Record<string, string[]>;
  privacyCheckPassed: boolean;
  validationResult?: {
    valid: boolean;
    compatible: boolean;
    installable: boolean;
    errors: NavPackValidationError[];
    warnings: string[];
  } | null;
}

export interface NavAuthoringSanitizedExportResult {
  ok: boolean;
  outputPath: string;
  strippedFrameCount: number;
  strippedIssueCount: number;
}

export interface NavAuthoringSanitizedFrameView {
  projectId: string;
  frameId: string;
  width: number;
  height: number;
  sceneHint: NavStartNodeKind;
  sanitized: true;
  pageCandidates: Array<{ sceneKind: NavStartNodeKind; confidence: number }>;
  textBoxes: NavAuthoringOcrBox[];
  detectedLandmarks: Array<{ id: string; label: string; box: [number, number, number, number]; confidence: number }>;
  detectedRows: Array<{ rowIndex: number; title?: string; ap?: number | null; bounds: [number, number, number, number]; isFullyVisible: boolean }>;
  evidenceIds: string[];
}

export interface NavAuthoringCaptureFrameResult {
  frame: NavAuthoringFrame;
  project?: NavAuthoringProjectDetail | null;
}

export interface NavAuthoringProjectDetail extends NavAuthoringProjectSummary {
  frames: NavAuthoringFrame[];
  draft?: NavAuthoringDraft | null;
  lastCalibrate?: NavAuthoringCalibrateResult | null;
  lastReplay?: NavAuthoringReplayResult | null;
}

// ---------------------------------------------------------------------------
// UGC Navigation Pack & Collection Index Types (§7.1–§7.3)
// ---------------------------------------------------------------------------

export const NAV_PACK_DISCUSSION_INLINE_MAX_BYTES = 153_600; // 150 KiB

export interface OnlineNavigationPackMeta {
  schemaVersion: 1;
  kind: 'fgaa.navigationPack';
  packId: string;
  packVersion: string;
  packSha256: string;
  byteLength: number;
  displayName?: string;
  description?: string;
  region: NavRegion;
  locale: string;
  scopeKind: NavPackScopeKind;
  minHostCapabilityVersion: number;
  questKeys: string[];
  verifiedStartsByQuest: Record<string, string[]>;
  verificationTier: NavVerificationTier;
  eventWindow?: NavEventWindow | null;
  missingGapsByQuest?: Record<string, string[]>;
  tags: string[];
  isRepoSubscription?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface OnlineNavigationPackPayload {
  schemaVersion: 1;
  kind: 'fgaa.navigationPackPayload';
  encoding: 'base64';
  packSha256: string;
  byteLength: number;
  packBase64: string;
}

export interface NavCollectionIndexPack {
  packId: string;
  packVersion: string;
  displayName: string;
  path: string;
  sha256: string;
  byteLength: number;
  region: NavRegion | string;
  locale: string;
  scopeKind: NavPackScopeKind | string;
  minHostCapabilityVersion: number;
  questKeys: string[];
  verifiedStartsByQuest: Record<string, string[]>;
  verificationTier: NavVerificationTier;
  eventWindow?: NavEventWindow | null;
  tags: string[];
  updatedAt: string;
}

export interface NavCollectionIndex {
  schemaVersion: 1;
  kind: 'fgaa.navigationPackCollectionIndex';
  collectionId: string;
  name: string;
  description: string;
  updatedAt: string;
  minHostCapabilityVersion: number;
  packs: NavCollectionIndexPack[];
  byQuestKey: Record<string, string[]>;
  repoUrl?: string;
  commitSha?: string;
}

export interface NavCollectionInspectResult {
  repoRef: {
    owner: string;
    repo: string;
    ref: string | null;
    subpath: string;
    canonicalUrl: string;
  };
  resolvedRef: string;
  commitSha: string;
  etag?: string | null;
  index: NavCollectionIndex;
}

export interface NavCollectionSubscriptionRecord {
  id: string;
  collectionId: string;
  name: string;
  repoUrl: string;
  commitSha?: string | null;
  lastCheckedAt?: string | null;
  installedPackIds: string[];
  hasUpdates?: boolean;
}

export interface NavCollectionUpdateCheckResult {
  subscriptionId: string;
  hasUpdates: boolean;
  commitSha: string;
  updatedPacks: NavCollectionIndexPack[];
  addedPacks: NavCollectionIndexPack[];
}

// ---------------------------------------------------------------------------
// Pure Helpers
// ---------------------------------------------------------------------------

export const HOST_NAV_PACK_CAPABILITY_VERSION = 1;
export const NAV_PACK_ID_REGEX = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export function normalizeNavRegion(raw: string | null | undefined): NavRegion | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'en' || lower === 'us' || lower === 'na' || lower === 'en bfgo') return 'na';
  if (lower === 'jp' || lower === 'jp bfgo') return 'jp';
  if (lower === 'cn') return 'cn';
  if (lower === 'tw') return 'tw';
  if (lower === 'kr') return 'kr';
  return null;
}

export function formatQuestKey(region: string, questId: number, phase: number): string {
  const norm = normalizeNavRegion(region) ?? region.trim().toLowerCase();
  return `${norm.toUpperCase()}/${questId}/${phase}`;
}

export function parseQuestKey(
  questKey: string,
): { region: NavRegion; questId: number; phase: number } | null {
  const match = /^([A-Za-z]{2})\/(\d+)\/(\d+)$/.exec(questKey.trim());
  if (!match) return null;
  const region = normalizeNavRegion(match[1]);
  const questId = Number(match[2]);
  const phase = Number(match[3]);
  if (!region || !Number.isSafeInteger(questId) || questId <= 0 || !Number.isSafeInteger(phase) || phase <= 0) {
    return null;
  }
  return { region, questId, phase };
}

export function isEventWindowExpired(
  eventWindow: NavEventWindow | null | undefined,
  nowEpochMs = Date.now(),
): boolean {
  if (!eventWindow) return false;
  return nowEpochMs > eventWindow.openUntilEpochMs;
}

export function isEventWindowNotOpenYet(
  eventWindow: NavEventWindow | null | undefined,
  nowEpochMs = Date.now(),
): boolean {
  if (!eventWindow) return false;
  return nowEpochMs < eventWindow.openFromEpochMs;
}

export function isEntryExpired(entry: NavCatalogEntry, nowEpochMs = Date.now()): boolean {
  if (entry.status === 'expired') return true;
  return isEventWindowExpired(entry.eventWindow, nowEpochMs);
}

export function isEntryNavigable(entry: NavCatalogEntry | null | undefined, nowEpochMs = Date.now()): boolean {
  if (!entry) return false;
  if (!entry.autoNavSupported) return false;
  if (entry.status !== 'ready_to_locate' && entry.status !== 'partial_start_only') return false;
  if (isEntryExpired(entry, nowEpochMs)) return false;
  return entry.verifiedStarts.length > 0;
}

export type NavDisplayBadgeKind =
  | 'local_device_verified'
  | 'author_reported_device'
  | 'rules_replayed'
  | 'partial_start_only'
  | 'candidate_only'
  | 'expired'
  | 'incompatible'
  | 'missing';

/**
 * Resolves the primary honest verification/status badge for a catalog entry.
 * Never upgrades `author_reported_device` or `rules_replayed` into `local_device_verified`.
 */
export function resolveEntryPrimaryBadge(
  entry: NavCatalogEntry | null | undefined,
  nowEpochMs = Date.now(),
): NavDisplayBadgeKind {
  if (!entry) return 'missing';
  if (entry.status === 'incompatible') return 'incompatible';
  if (isEntryExpired(entry, nowEpochMs)) return 'expired';
  if (entry.status === 'candidate_only') return 'candidate_only';
  if (entry.status === 'partial_start_only') return 'partial_start_only';
  switch (entry.verificationTier) {
    case 'local_device_verified':
      return 'local_device_verified';
    case 'author_reported_device':
      return 'author_reported_device';
    case 'rules_replayed':
      return 'rules_replayed';
    case 'unverified':
    default:
      return 'candidate_only';
  }
}

export function toRouteCapabilityInfo(
  entry: NavCatalogEntry,
  nowEpochMs = Date.now(),
): RouteCapabilityInfo {
  const expired = isEntryExpired(entry, nowEpochMs);
  const navigable = isEntryNavigable(entry, nowEpochMs);
  return {
    questKey: entry.questKey,
    region: String(entry.region).toUpperCase(),
    questId: entry.questId,
    phase: entry.phase,
    name: entry.name,
    autoNavSupported: navigable,
    expired,
    apCost: entry.apCost,
    status: entry.status,
    verificationTier: entry.verificationTier,
    verifiedStarts: [...entry.verifiedStarts],
    winningPackId: entry.winningSource.packId,
    halfApAllowed: entry.halfApAllowed,
    hasConflict: entry.hasConflict,
    note:
      entry.status === 'incompatible'
        ? entry.incompatibilityReason ?? 'incompatible'
        : entry.status === 'partial_start_only'
          ? `partial_start_only:${entry.verifiedStarts.join(',')}`
          : undefined,
  };
}

export function createEmptyNavigationCatalogSnapshot(): NavigationCatalogSnapshot {
  return {
    schemaVersion: 1,
    catalogRev: 0,
    generatedAtEpochMs: 0,
    hostCapabilityVersion: HOST_NAV_PACK_CAPABILITY_VERSION,
    otaVersion: null,
    previousCatalogRev: null,
    canRollback: false,
    activeLeases: [],
    packs: [],
    entries: [],
    conflicts: [],
    coverageSummary: {
      totalEntries: 0,
      readyToLocateCount: 0,
      partialStartOnlyCount: 0,
      localDeviceVerifiedCount: 0,
      authorReportedDeviceCount: 0,
      rulesReplayedCount: 0,
      expiredCount: 0,
      conflictCount: 0,
    },
  };
}
