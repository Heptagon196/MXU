export type VoiceModelId = 'small' | 'kotoba';

export type VoiceDownloadProvider = 'huggingface' | 'hf_mirror' | 'custom';

export type VoiceModelState =
  | 'not_downloaded'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'ready'
  | 'error';

export type VoiceDownloadPhase =
  | 'preparing'
  | 'downloading'
  | 'verifying'
  | 'trial_loading'
  | 'publishing'
  | 'completed'
  | 'paused'
  | 'cancelled'
  | 'error';

export const VOICE_DOWNLOAD_PROGRESS_EVENT = 'fgaa-voice-download-progress';

export interface VoiceModelStaticSpec {
  id: VoiceModelId;
  titleZh: string;
  titleEn: string;
  actualModelName: string;
  filename: string;
  repo: string;
  revision: string;
  expectedBytes: number;
  sha256: string;
  downloadSizeLabel: string;
  recommendedFreeStorageBytes: number;
  recommendedFreeStorageLabel: string;
  recommendedFreeMemoryBytes: number;
  recommendedFreeMemoryLabel: string;
  windowsSpec: string;
  androidSpec: string;
  whoFor: string;
  usageTip: string;
}

/**
 * Fixed pinned model specifications matching docs/ai/servant-voice-transcription.md.
 * File sizes and SHA-256 hashes are exact upstream metadata; hardware specs are advisory.
 */
export const VOICE_MODEL_SPECS: Record<VoiceModelId, VoiceModelStaticSpec> = {
  small: {
    id: 'small',
    titleZh: 'Small · Balanced',
    titleEn: 'Small · Balanced',
    actualModelName: 'Whisper Small Multilingual Q5_1',
    filename: 'ggml-small-q5_1.bin',
    repo: 'ggerganov/whisper.cpp',
    revision: '5359861c739e955e79d9a303bcbc70fb988958b1',
    expectedBytes: 190085487,
    sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
    downloadSizeLabel: '190.1 MB (181.3 MiB)',
    recommendedFreeStorageBytes: 450 * 1024 * 1024,
    recommendedFreeStorageLabel: '450 MiB',
    recommendedFreeMemoryBytes: Math.round(1.5 * 1024 * 1024 * 1024),
    recommendedFreeMemoryLabel: '~1.5 GiB+',
    windowsSpec: '64-bit quad-core CPU, 8 GB RAM',
    androidSpec: 'ARM64, 6 GB RAM+',
    whoFor: 'Smaller download, mobile trial, or limited available memory',
    usageTip: 'Balanced footprint and speed',
  },
  kotoba: {
    id: 'kotoba',
    titleZh: 'Kotoba · Japanese First',
    titleEn: 'Kotoba · Japanese First',
    actualModelName: 'Kotoba Whisper v2.0 Q5_0',
    filename: 'ggml-kotoba-whisper-v2.0-q5_0.bin',
    repo: 'kotoba-tech/kotoba-whisper-v2.0-ggml',
    revision: 'e3a0cf6a62b95911703cfb97d819292e058f12c3',
    expectedBytes: 537819875,
    sha256: '4a3b92192b5d3578ff854a5876213e2e27af0c2d357492c2d14271e82c303658',
    downloadSizeLabel: '537.8 MB (512.9 MiB)',
    recommendedFreeStorageBytes: Math.round(1.2 * 1024 * 1024 * 1024),
    recommendedFreeStorageLabel: '1.2 GiB',
    recommendedFreeMemoryBytes: 3 * 1024 * 1024 * 1024,
    recommendedFreeMemoryLabel: '~3 GiB+',
    windowsSpec: '64-bit 6-core+ CPU, 16 GB RAM',
    androidSpec: 'Modern ARM64, 12 GB RAM recommended',
    whoFor: 'Japanese-focused transcription on PC or high-memory mobile devices',
    usageTip: 'Japanese-specialized with higher resource usage; test one line first',
  },
};

export const VOICE_MODEL_ORDER: readonly VoiceModelId[] = ['small', 'kotoba'] as const;

export const BOTH_MODELS_STORAGE_MIB_LABEL = '694.2 MiB';

// ============================================================================
// IPC DTOs — exact 1:1 mirror of Rust src-tauri/src/voice_asr/ (#46 contract)
// ============================================================================

export interface VoiceDownloadProgressEvent {
  modelId: VoiceModelId;
  phase: VoiceDownloadPhase;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  sourceUrl: string;
  provider: VoiceDownloadProvider;
  resumed: boolean;
  error?: string | null;
  missingStorageBytes?: number | null;
}

export interface VoiceDownloadSourceConfig {
  provider: VoiceDownloadProvider;
  customBaseUrl?: string | null;
  allowAutoFallback?: boolean;
}

export interface VoiceModelStatus {
  id: VoiceModelId;
  displayName: string;
  actualModelName: string;
  filename: string;
  repo: string;
  revision: string;
  expectedBytes: number;
  sha256: string;
  recommendedFreeStorageBytes: number;
  recommendedFreeMemoryBytes: number;
  state: VoiceModelState;
  installed: boolean;
  active: boolean;
  loaded: boolean;
  localBytes: number;
  partialBytes: number;
  sourceLabel?: string | null;
  localPath?: string | null;
  installedAt?: string | null;
  lastError?: string | null;
  missingStorageBytes?: number | null;
}

export interface VoiceBenchmarkRecord {
  modelId: VoiceModelId;
  modelVersion: string;
  svtId: number;
  voiceKey: string;
  audioDurationMs: number;
  loadTimeMs: number;
  transcribeTimeMs: number;
  text: string;
  unreliable: boolean;
  unreliableReasons: string[];
  testedAt: string;
}

export interface VoiceAsrStatus {
  runtimeAvailable: boolean;
  runtimePath?: string | null;
  runtimeVersion?: string | null;
  runtimeError?: string | null;
  activeModelId: VoiceModelId | null;
  loadedModelId: VoiceModelId | null;
  busy: boolean;
  downloadSource: VoiceDownloadSourceConfig;
  models: VoiceModelStatus[];
  deviceBenchmarks: Record<string, VoiceBenchmarkRecord>;
  availableStorageBytes: number;
  availableMemoryBytes: number;
  totalMemoryBytes: number;
  lowMemoryWarning: boolean;
  defaultUseInitialPrompt: boolean;
  idleUnloadSecs: number;
}

export interface VoiceUpdateSettingsInput {
  defaultUseInitialPrompt?: boolean;
  idleUnloadSecs?: number;
}

export interface VoiceDownloadModelInput {
  modelId: VoiceModelId;
  activateAfterDownload: boolean;
  sourceOverride?: VoiceDownloadSourceConfig | null;
}

export interface VoiceImportModelInput {
  modelId: VoiceModelId;
  sourcePath: string;
  activateAfterImport: boolean;
}

export interface VoiceSelectModelResult {
  ok: boolean;
  activeModelId: VoiceModelId | null;
  previousModelId: VoiceModelId | null;
  loadTimeMs?: number | null;
  error?: string | null;
}

export interface VoiceAudioSegmentStatus {
  index: number;
  url: string;
  cached: boolean;
  localPath?: string | null;
  sizeBytes: number;
  delaySecs: number;
  error?: string | null;
}

export interface VoicePrepareAudioInput {
  svtId: number;
  voiceKey: string;
  audioAssets: string[];
  delay?: number[];
  offlineOnly?: boolean;
}

export interface VoicePrepareAudioResult {
  svtId: number;
  voiceKey: string;
  audioContentSha256: string;
  totalDurationMs: number;
  segmentCount: number;
  cachedSegments: VoiceAudioSegmentStatus[];
  failedSegments: VoiceAudioSegmentStatus[];
  allCached: boolean;
  isEmptyTrack: boolean;
}

export interface VoiceBuildPromptInput {
  svtId: number;
  groupType: string;
  relatedSvtIds?: number[];
}

export interface VoiceBuildPromptResult {
  prompt: string;
  terms: string[];
}

export interface VoiceModelTranscript {
  modelId: VoiceModelId | string;
  modelVersion: string;
  audioContentSha256: string;
  text: string;
  unreliable: boolean;
  unreliableReasons: string[];
  usedInitialPrompt: boolean;
  audioDurationMs: number;
  transcribeTimeMs: number;
  createdAt: string;
}

export interface VoiceManualRevision {
  text: string;
  baseModelId?: VoiceModelId | string | null;
  updatedAt: string;
}

export interface VoiceTranscriptRecord {
  svtId: number;
  voiceKey: string;
  voiceIds: string[];
  audioContentSha256: string;
  resultsByModel: Record<string, VoiceModelTranscript>;
  preferredModelId?: VoiceModelId | string | null;
  manualRevision?: VoiceManualRevision | null;
  updatedAt: string;
}

export interface VoiceTranscribeLineInput {
  svtId: number;
  voiceKey: string;
  voiceIds?: string[];
  groupType?: string;
  audioAssets: string[];
  delay?: number[];
  modelId?: VoiceModelId | null;
  useInitialPrompt?: boolean;
  initialPromptOverride?: string | null;
  relatedSvtIds?: number[];
  forceRetranscribe?: boolean;
  offlineOnly?: boolean;
  taskId?: string | null;
  isBatchItem?: boolean;
}

export interface VoiceTranscribeResult {
  svtId: number;
  voiceKey: string;
  modelId: VoiceModelId;
  modelVersion: string;
  audioContentSha256: string;
  text: string;
  unreliable: boolean;
  unreliableReasons: string[];
  usedInitialPrompt: boolean;
  initialPromptUsed?: string | null;
  fromCache: boolean;
  audioDurationMs: number;
  loadTimeMs: number;
  transcribeTimeMs: number;
  segmentCount: number;
  chunkCount: number;
  failedAudioSegments: number;
  lowMemoryWarning: boolean;
  createdAt: string;
  entry: VoiceTranscriptRecord;
}

export interface VoiceBenchmarkInput {
  svtId: number;
  voiceKey: string;
  groupType?: string;
  audioAssets: string[];
  delay?: number[];
  modelId?: VoiceModelId | null;
  useInitialPrompt?: boolean;
  relatedSvtIds?: number[];
}

export interface VoiceListTranscriptsResult {
  svtId: number;
  records: Record<string, VoiceTranscriptRecord>;
}

export interface VoiceSaveRevisionInput {
  svtId: number;
  voiceKey: string;
  revisedText: string;
  baseModelId?: VoiceModelId | string | null;
}

export interface VoiceRestoreOriginalInput {
  svtId: number;
  voiceKey: string;
  preferredModelId?: VoiceModelId | string | null;
}

export interface VoiceSyncPayload {
  schemaVersion: 1;
  exportedAt: string;
  records: VoiceTranscriptRecord[];
}

export interface VoiceSyncImportResult {
  importedServants: number;
  importedRecords: number;
  mergedRecords: number;
  skippedRecords: number;
}

// ============================================================================
// Frontend Display & Audio Playback Types
// ============================================================================

export type VoiceCaptionSourceKind =
  | 'upstream'
  | 'manual'
  | 'small'
  | 'kotoba'
  | 'community_proofread'
  | 'community_asr';

export type VoiceZhSourceKind =
  | 'upstream'
  | 'local_manual'
  | 'ai'
  | 'community_proofread'
  | 'community_ai';

export interface VoiceSourceProvenanceInfo {
  sourceLabel: string;
  sourceId?: string;
  author?: string | null;
  model?: string | null;
  quality?: string;
  origin?: string;
  originUrl?: string | null;
  updatedAt?: string | null;
  stale?: boolean;
}

export interface CommunityVoiceAlternative {
  textJp: string;
  origin: string;
  sourceLabel: string;
  sourceId?: string;
  author?: string | null;
  model?: string | null;
  updatedAt?: string | null;
  audioContentSha256?: string;
  unreliable?: boolean;
  notes?: string;
}

export interface VoiceAudioPlaySegment {
  index: number;
  url: string;
  delaySecs: number;
}

export interface VoiceAudioPlan {
  segments: VoiceAudioPlaySegment[];
  isEmptyTrack: boolean;
}

export interface ResolvedVoiceLineDisplay {
  /** Official upstream Japanese caption (always protected, never overwritten). */
  upstreamJp: string | null;
  /** Official upstream Chinese caption when available. */
  upstreamCn: string | null;
  /** True when upstream Japanese already exists (no model or AI key needed). */
  hasUpstreamJp: boolean;
  /** Effective Japanese text shown to the player. */
  displayJp: string | null;
  /** Source label for the effective Japanese text. */
  jpSourceKind: VoiceCaptionSourceKind | null;
  /** Model ID backing the effective ASR text if applicable. */
  jpModelId: VoiceModelId | null;
  /** Effective Chinese text shown (upstream CN prioritized over manual/community/AI translation). */
  displayZh: string | null;
  /** Source label for Chinese text. */
  zhSourceKind: VoiceZhSourceKind | null;
  /** Provenance details for the effective JP caption (for tooltips/popovers). */
  jpProvenance?: VoiceSourceProvenanceInfo | null;
  /** Provenance details for the effective ZH caption (for tooltips/popovers). */
  zhProvenance?: VoiceSourceProvenanceInfo | null;
  /** True when the displayed ZH translation is marked stale relative to current JP text. */
  zhStale?: boolean;
  /** Primary community JP transcript available for this line (for display and side-by-side comparison). */
  communityTranscript?: CommunityVoiceAlternative | null;
  /** Additional community JP transcript alternatives if multiple sources provide this line. */
  communityAlternatives?: CommunityVoiceAlternative[];
  /** True when a community JP transcript is available for this line. */
  hasCommunityTranscript?: boolean;
  /** True when community `audioContentSha256` differs from locally cached audio hash (§2.2 B #3). */
  audioShaMismatch?: boolean;
  /** True when at least two distinct transcript sources (Small / Kotoba / Community) can be compared. */
  hasComparableSources?: boolean;
  /** True when the displayed ASR transcript is flagged unreliable (short shout / silence / loop). */
  unreliable: boolean;
  unreliableReasons: string[];
  /** Present when manual revision exists (only applies to ASR caption, never overwrites upstream). */
  hasManualRevision: boolean;
  /** True when both small and kotoba transcripts exist for side-by-side comparison. */
  hasDualModelResults: boolean;
  smallResult: VoiceModelTranscript | null;
  kotobaResult: VoiceModelTranscript | null;
  /** True when user can restore ASR original text (i.e. manual revision exists and an ASR transcript exists). */
  canRestoreOriginal: boolean;
}

export interface VoiceSelfTestCandidate {
  svtId: number;
  voiceKey: string;
  label: string;
  groupType?: string;
  audioAssets: string[];
  delay?: number[];
  relatedSvtIds?: number[];
}
