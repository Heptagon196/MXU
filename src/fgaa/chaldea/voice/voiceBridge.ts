import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import i18n from 'i18next';
import type { AiHostConfig, AiProviderConfig } from '../../ai/types';
import {
  fetchAiTranslation,
  normalizeWikiAiTargetLang,
  saveAiTranslation,
  type WikiAiTranslationRecord,
  type WikiServantDetail,
  type WikiVoiceLine,
} from '../chaldeaDataStore';

const JAPANESE_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/;

function tvoice(key: string, fallback: string): string {
  if (!i18n.isInitialized) return fallback;
  return i18n.t(key, { ns: 'fgaa', defaultValue: fallback });
}

function containsJapanese(text?: string | null): boolean {
  return Boolean(text && JAPANESE_KANA_RE.test(text));
}

export class VoiceAiNotConfiguredError extends Error {
  constructor(
    message = i18n.t('voiceAsr.line.aiNotConfigured', {
      ns: 'fgaa',
      defaultValue:
        'AI translation model is not configured yet (Settings → AI Assistant). Offline Japanese ASR still works.',
    }),
  ) {
    super(message);
    this.name = 'AiNotConfiguredError';
  }
}

const isTauriRuntime = () =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
import {
  VOICE_DOWNLOAD_PROGRESS_EVENT,
  VOICE_MODEL_ORDER,
  VOICE_MODEL_SPECS,
  type CommunityVoiceAlternative,
  type ResolvedVoiceLineDisplay,
  type VoiceAsrStatus,
  type VoiceAudioPlan,
  type VoiceAudioPlaySegment,
  type VoiceBenchmarkInput,
  type VoiceBenchmarkRecord,
  type VoiceBuildPromptInput,
  type VoiceBuildPromptResult,
  type VoiceDownloadModelInput,
  type VoiceDownloadProgressEvent,
  type VoiceDownloadSourceConfig,
  type VoiceImportModelInput,
  type VoiceListTranscriptsResult,
  type VoiceModelId,
  type VoiceModelStatus,
  type VoiceModelTranscript,
  type VoicePrepareAudioInput,
  type VoicePrepareAudioResult,
  type VoiceRestoreOriginalInput,
  type VoiceSaveRevisionInput,
  type VoiceSelectModelResult,
  type VoiceSourceProvenanceInfo,
  type VoiceSyncImportResult,
  type VoiceSyncPayload,
  type VoiceTranscribeLineInput,
  type VoiceTranscribeResult,
  type VoiceTranscriptRecord,
  type VoiceUpdateSettingsInput,
  type VoiceZhSourceKind,
} from './types';
import type { ResolvedTextField, ResolvedVoiceTranscript } from '../localization/types';

// ============================================================================
// 1. Voice ASR Host Bridge Interface (exact 1:1 mirror of 22 fgaa_voice_* IPCs)
// ============================================================================

export interface VoiceBridgeAdapter {
  getStatus(): Promise<VoiceAsrStatus>;
  getDownloadSource(): Promise<VoiceDownloadSourceConfig>;
  setDownloadSource(config: VoiceDownloadSourceConfig): Promise<VoiceDownloadSourceConfig>;
  updateSettings(input: VoiceUpdateSettingsInput): Promise<VoiceAsrStatus>;
  downloadModel(input: VoiceDownloadModelInput): Promise<VoiceModelStatus>;
  pauseDownload(modelId: VoiceModelId): Promise<VoiceModelStatus>;
  cancelDownload(modelId: VoiceModelId, deletePartial?: boolean): Promise<VoiceModelStatus>;
  importModel(input: VoiceImportModelInput): Promise<VoiceModelStatus>;
  selectModel(modelId: VoiceModelId | null): Promise<VoiceSelectModelResult>;
  deleteModel(modelId: VoiceModelId): Promise<VoiceAsrStatus>;
  unloadModel(): Promise<boolean>;
  prepareAudio(input: VoicePrepareAudioInput): Promise<VoicePrepareAudioResult>;
  buildPrompt(input: VoiceBuildPromptInput): Promise<VoiceBuildPromptResult>;
  transcribeLine(input: VoiceTranscribeLineInput): Promise<VoiceTranscribeResult>;
  benchmark(input: VoiceBenchmarkInput): Promise<VoiceBenchmarkRecord>;
  cancelTranscription(taskId?: string | null): Promise<boolean>;
  listTranscripts(svtId: number): Promise<VoiceListTranscriptsResult>;
  saveRevision(input: VoiceSaveRevisionInput): Promise<VoiceTranscriptRecord>;
  restoreOriginal(input: VoiceRestoreOriginalInput): Promise<VoiceTranscriptRecord>;
  deleteTranscript(svtId: number, voiceKey: string, modelId?: VoiceModelId | null): Promise<boolean>;
  exportSyncPayload(): Promise<VoiceSyncPayload>;
  importSyncPayload(payload: VoiceSyncPayload, merge?: boolean): Promise<VoiceSyncImportResult>;
  listenDownloadProgress(
    handler: (event: VoiceDownloadProgressEvent) => void,
  ): Promise<() => void>;
}

export function createDefaultVoiceAsrStatus(): VoiceAsrStatus {
  const models: VoiceModelStatus[] = VOICE_MODEL_ORDER.map((id) => {
    const spec = VOICE_MODEL_SPECS[id];
    return {
      id,
      displayName: spec.titleZh,
      actualModelName: spec.actualModelName,
      filename: spec.filename,
      repo: spec.repo,
      revision: spec.revision,
      expectedBytes: spec.expectedBytes,
      sha256: spec.sha256,
      recommendedFreeStorageBytes: spec.recommendedFreeStorageBytes,
      recommendedFreeMemoryBytes: spec.recommendedFreeMemoryBytes,
      state: 'not_downloaded',
      installed: false,
      active: false,
      loaded: false,
      localBytes: 0,
      partialBytes: 0,
      sourceLabel: null,
      localPath: null,
      installedAt: null,
      lastError: null,
      missingStorageBytes: null,
    };
  });

  return {
    runtimeAvailable: false,
    runtimePath: null,
    runtimeVersion: null,
    runtimeError: null,
    activeModelId: null,
    loadedModelId: null,
    busy: false,
    downloadSource: {
      provider: 'huggingface',
      customBaseUrl: null,
      allowAutoFallback: false,
    },
    models,
    deviceBenchmarks: {},
    availableStorageBytes: 0,
    availableMemoryBytes: 0,
    totalMemoryBytes: 0,
    lowMemoryWarning: false,
    defaultUseInitialPrompt: true,
    idleUnloadSecs: 180,
  };
}

function createTauriVoiceBridge(): VoiceBridgeAdapter {
  return {
    getStatus: () => invoke<VoiceAsrStatus>('fgaa_voice_get_status'),
    getDownloadSource: () => invoke<VoiceDownloadSourceConfig>('fgaa_voice_get_download_source'),
    setDownloadSource: (config) =>
      invoke<VoiceDownloadSourceConfig>('fgaa_voice_set_download_source', { config }),
    updateSettings: (input) => invoke<VoiceAsrStatus>('fgaa_voice_update_settings', { input }),
    downloadModel: (input) => invoke<VoiceModelStatus>('fgaa_voice_download_model', { input }),
    pauseDownload: (modelId) => invoke<VoiceModelStatus>('fgaa_voice_pause_download', { modelId }),
    cancelDownload: (modelId, deletePartial = false) =>
      invoke<VoiceModelStatus>('fgaa_voice_cancel_download', { modelId, deletePartial }),
    importModel: (input) => invoke<VoiceModelStatus>('fgaa_voice_import_model', { input }),
    selectModel: (modelId) =>
      invoke<VoiceSelectModelResult>('fgaa_voice_select_model', { modelId }),
    deleteModel: (modelId) => invoke<VoiceAsrStatus>('fgaa_voice_delete_model', { modelId }),
    unloadModel: () => invoke<boolean>('fgaa_voice_unload_model'),
    prepareAudio: (input) =>
      invoke<VoicePrepareAudioResult>('fgaa_voice_prepare_audio', { input }),
    buildPrompt: (input) => invoke<VoiceBuildPromptResult>('fgaa_voice_build_prompt', { input }),
    transcribeLine: (input) =>
      invoke<VoiceTranscribeResult>('fgaa_voice_transcribe_line', { input }),
    benchmark: (input) => invoke<VoiceBenchmarkRecord>('fgaa_voice_benchmark', { input }),
    cancelTranscription: (taskId = null) =>
      invoke<boolean>('fgaa_voice_cancel_transcription', { taskId }),
    listTranscripts: (svtId) =>
      invoke<VoiceListTranscriptsResult>('fgaa_voice_list_transcripts', { svtId }),
    saveRevision: (input) =>
      invoke<VoiceTranscriptRecord>('fgaa_voice_save_revision', { input }),
    restoreOriginal: (input) =>
      invoke<VoiceTranscriptRecord>('fgaa_voice_restore_original', { input }),
    deleteTranscript: (svtId, voiceKey, modelId = null) =>
      invoke<boolean>('fgaa_voice_delete_transcript', { svtId, voiceKey, modelId }),
    exportSyncPayload: () => invoke<VoiceSyncPayload>('fgaa_voice_export_sync_payload'),
    importSyncPayload: (payload, merge = true) =>
      invoke<VoiceSyncImportResult>('fgaa_voice_import_sync_payload', { payload, merge }),
    listenDownloadProgress: async (handler) => {
      const unlisten = await listen<VoiceDownloadProgressEvent>(
        VOICE_DOWNLOAD_PROGRESS_EVENT,
        (event) => {
          if (event.payload) handler(event.payload);
        },
      );
      return unlisten;
    },
  };
}

function createUnavailableFallbackBridge(): VoiceBridgeAdapter {
  let state = createDefaultVoiceAsrStatus();
  const transcriptsBySvt = new Map<number, Record<string, VoiceTranscriptRecord>>();
  return {
    getStatus: async () => structuredClone(state),
    getDownloadSource: async () => structuredClone(state.downloadSource),
    setDownloadSource: async (config) => {
      state = {
        ...state,
        downloadSource: {
          provider: config.provider,
          customBaseUrl: config.customBaseUrl ?? null,
          allowAutoFallback: false,
        },
      };
      return structuredClone(state.downloadSource);
    },
    updateSettings: async (input) => {
      state = {
        ...state,
        ...(typeof input.defaultUseInitialPrompt === 'boolean'
          ? { defaultUseInitialPrompt: input.defaultUseInitialPrompt }
          : {}),
        ...(typeof input.idleUnloadSecs === 'number'
          ? { idleUnloadSecs: input.idleUnloadSecs }
          : {}),
      };
      return structuredClone(state);
    },
    downloadModel: async () => {
      throw new Error('VOICE_ASR_HOST_UNAVAILABLE');
    },
    pauseDownload: async (modelId) => {
      const found = state.models.find((m) => m.id === modelId);
      if (!found) throw new Error('UNKNOWN_MODEL');
      return structuredClone(found);
    },
    cancelDownload: async (modelId) => {
      const found = state.models.find((m) => m.id === modelId);
      if (!found) throw new Error('UNKNOWN_MODEL');
      return structuredClone(found);
    },
    importModel: async () => {
      throw new Error('VOICE_ASR_HOST_UNAVAILABLE');
    },
    selectModel: async (modelId) => ({
      ok: modelId === null,
      activeModelId: modelId === null ? null : state.activeModelId,
      previousModelId: state.activeModelId,
      error: modelId === null ? null : 'VOICE_ASR_HOST_UNAVAILABLE',
    }),
    deleteModel: async () => structuredClone(state),
    unloadModel: async () => true,
    prepareAudio: async (input) => ({
      svtId: input.svtId,
      voiceKey: input.voiceKey,
      audioContentSha256: '',
      totalDurationMs: 0,
      segmentCount: input.audioAssets.length,
      cachedSegments: [],
      failedSegments: [],
      allCached: false,
      isEmptyTrack: input.audioAssets.length === 0,
    }),
    buildPrompt: async () => ({ prompt: '', terms: [] }),
    transcribeLine: async () => {
      throw new Error('VOICE_ASR_HOST_UNAVAILABLE');
    },
    benchmark: async () => {
      throw new Error('VOICE_ASR_HOST_UNAVAILABLE');
    },
    cancelTranscription: async () => false,
    listTranscripts: async (svtId) => ({
      svtId,
      records: structuredClone(transcriptsBySvt.get(svtId) ?? {}),
    }),
    saveRevision: async (input) => {
      const map = transcriptsBySvt.get(input.svtId) ?? {};
      const now = new Date().toISOString();
      const existing = map[input.voiceKey] ?? {
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        voiceIds: [],
        audioContentSha256: '',
        resultsByModel: {},
        preferredModelId: input.baseModelId ?? null,
        manualRevision: null,
        updatedAt: now,
      };
      const updated: VoiceTranscriptRecord = {
        ...existing,
        manualRevision: {
          text: input.revisedText,
          baseModelId: input.baseModelId ?? existing.preferredModelId ?? null,
          updatedAt: now,
        },
        updatedAt: now,
      };
      map[input.voiceKey] = updated;
      transcriptsBySvt.set(input.svtId, map);
      return structuredClone(updated);
    },
    restoreOriginal: async (input) => {
      const map = transcriptsBySvt.get(input.svtId) ?? {};
      const existing = map[input.voiceKey];
      if (!existing) throw new Error('VOICE_TRANSCRIPT_NOT_FOUND');
      const now = new Date().toISOString();
      const updated: VoiceTranscriptRecord = {
        ...existing,
        manualRevision: null,
        ...(input.preferredModelId !== undefined
          ? { preferredModelId: input.preferredModelId }
          : {}),
        updatedAt: now,
      };
      map[input.voiceKey] = updated;
      transcriptsBySvt.set(input.svtId, map);
      return structuredClone(updated);
    },
    deleteTranscript: async (svtId, voiceKey) => {
      const map = transcriptsBySvt.get(svtId);
      if (!map || !(voiceKey in map)) return false;
      delete map[voiceKey];
      return true;
    },
    exportSyncPayload: async () => ({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      records: [...transcriptsBySvt.values()].flatMap((m) =>
        Object.values(m).map((rec) => structuredClone(rec)),
      ),
    }),
    importSyncPayload: async (payload) => {
      const svts = new Set<number>();
      let importedRecords = 0;
      for (const rec of payload.records) {
        const map = transcriptsBySvt.get(rec.svtId) ?? {};
        map[rec.voiceKey] = structuredClone(rec);
        transcriptsBySvt.set(rec.svtId, map);
        svts.add(rec.svtId);
        importedRecords += 1;
      }
      return {
        importedServants: svts.size,
        importedRecords,
        mergedRecords: 0,
        skippedRecords: 0,
      };
    },
    listenDownloadProgress: async () => () => {},
  };
}

let activeAdapter: VoiceBridgeAdapter | null = null;

export function getVoiceBridge(): VoiceBridgeAdapter {
  if (activeAdapter) return activeAdapter;
  activeAdapter = isTauriRuntime() ? createTauriVoiceBridge() : createUnavailableFallbackBridge();
  return activeAdapter;
}

export function setVoiceBridgeAdapter(adapter: VoiceBridgeAdapter | null): void {
  activeAdapter = adapter;
}

export function resetVoiceBridgeAdapter(): void {
  activeAdapter = null;
}

// ============================================================================
// 2. Download Source URL Validation (Independent from GitHub proxy)
// ============================================================================

export function validateCustomVoiceSourceUrl(raw: string): {
  ok: boolean;
  normalized?: string;
  error?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'CUSTOM_URL_EMPTY' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'CUSTOM_URL_INVALID' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'CUSTOM_URL_HTTPS_REQUIRED' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'CUSTOM_URL_CREDENTIALS_FORBIDDEN' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'CUSTOM_URL_QUERY_FORBIDDEN' };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    normalized: `${parsed.origin}${cleanPath}`,
  };
}

export function buildPinnedModelUrl(
  modelId: VoiceModelId,
  source: VoiceDownloadSourceConfig,
): string {
  const spec = VOICE_MODEL_SPECS[modelId];
  let base = 'https://huggingface.co';
  if (source.provider === 'hf_mirror') {
    base = 'https://hf-mirror.com';
  } else if (source.provider === 'custom' && source.customBaseUrl) {
    const validated = validateCustomVoiceSourceUrl(source.customBaseUrl);
    if (!validated.ok || !validated.normalized) {
      throw new Error(validated.error ?? 'CUSTOM_URL_INVALID');
    }
    base = validated.normalized;
  }
  return `${base}/${spec.repo}/resolve/${spec.revision}/${spec.filename}`;
}

// ============================================================================
// 3. Multi-Segment Audio Plan & Sequential Delay Player
// ============================================================================

export function resolveVoiceAudioPlan(line: WikiVoiceLine): VoiceAudioPlan {
  const segments: VoiceAudioPlaySegment[] = [];
  const rawAssets =
    Array.isArray(line.audioAssets) && line.audioAssets.length > 0
      ? line.audioAssets
      : line.audioUrl
        ? [line.audioUrl]
        : [];
  const rawDelays = Array.isArray(line.delay) ? line.delay : [];

  for (let i = 0; i < rawAssets.length; i += 1) {
    const url = typeof rawAssets[i] === 'string' ? rawAssets[i].trim() : '';
    if (!url) continue;
    const rawDelay = Number(rawDelays[i] ?? 0);
    const delaySecs = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : 0;
    segments.push({
      index: segments.length,
      url,
      delaySecs,
    });
  }

  return {
    segments,
    isEmptyTrack: segments.length === 0,
  };
}

export interface PlayableAudioHandle {
  play(): Promise<void> | void;
  pause(): void;
  onended: (() => void) | null;
  onerror: ((err?: unknown) => void) | null;
}

export interface MultiSegmentPlayerDeps {
  createAudio?: (url: string) => PlayableAudioHandle;
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface MultiSegmentPlayCallbacks {
  onSegmentStart?: (segmentIndex: number, totalSegments: number, segment: VoiceAudioPlaySegment) => void;
  onSegmentError?: (segmentIndex: number, totalSegments: number, segment: VoiceAudioPlaySegment) => void;
  onFinish?: (summary: { playedCount: number; failedCount: number; aborted: boolean }) => void;
}

/**
 * Plays multi-segment FGO voice lines sequentially respecting `delay` seconds before each clip,
 * handling empty tracks, single-segment playback failures, and clean abort on stop/switch.
 */
export class MultiSegmentAudioPlayer {
  private readonly createAudio: (url: string) => PlayableAudioHandle;
  private readonly setTimeoutFn: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  private currentAudio: PlayableAudioHandle | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private activeToken = 0;
  private activeKey: string | null = null;

  constructor(deps?: MultiSegmentPlayerDeps) {
    this.createAudio = deps?.createAudio ?? ((url) => new Audio(url) as unknown as PlayableAudioHandle);
    this.setTimeoutFn = deps?.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimeoutFn = deps?.clearTimeoutFn ?? ((id) => clearTimeout(id));
  }

  getPlayingKey(): string | null {
    return this.activeKey;
  }

  stop(): void {
    this.activeToken += 1;
    this.activeKey = null;
    if (this.pendingTimer !== null) {
      this.clearTimeoutFn(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.currentAudio) {
      this.currentAudio.onended = null;
      this.currentAudio.onerror = null;
      try {
        this.currentAudio.pause();
      } catch {
        // Ignore pause errors during teardown.
      }
      this.currentAudio = null;
    }
  }

  async play(
    key: string,
    plan: VoiceAudioPlan,
    callbacks?: MultiSegmentPlayCallbacks,
  ): Promise<{ playedCount: number; failedCount: number; aborted: boolean; emptyTrack: boolean }> {
    this.stop();
    if (plan.isEmptyTrack || plan.segments.length === 0) {
      return { playedCount: 0, failedCount: 0, aborted: false, emptyTrack: true };
    }

    const token = ++this.activeToken;
    this.activeKey = key;
    let playedCount = 0;
    let failedCount = 0;
    const total = plan.segments.length;

    for (let i = 0; i < total; i += 1) {
      if (this.activeToken !== token) {
        callbacks?.onFinish?.({ playedCount, failedCount, aborted: true });
        return { playedCount, failedCount, aborted: true, emptyTrack: false };
      }

      const segment = plan.segments[i];
      if (segment.delaySecs > 0) {
        const waited = await this.waitDelay(Math.round(segment.delaySecs * 1000), token);
        if (!waited || this.activeToken !== token) {
          callbacks?.onFinish?.({ playedCount, failedCount, aborted: true });
          return { playedCount, failedCount, aborted: true, emptyTrack: false };
        }
      }

      callbacks?.onSegmentStart?.(i, total, segment);
      const ok = await this.playSingleSegment(segment.url, token);
      if (this.activeToken !== token) {
        callbacks?.onFinish?.({ playedCount, failedCount, aborted: true });
        return { playedCount, failedCount, aborted: true, emptyTrack: false };
      }
      if (ok) {
        playedCount += 1;
      } else {
        failedCount += 1;
        callbacks?.onSegmentError?.(i, total, segment);
      }
    }

    if (this.activeToken === token) {
      this.activeKey = null;
    }
    callbacks?.onFinish?.({ playedCount, failedCount, aborted: false });
    return { playedCount, failedCount, aborted: false, emptyTrack: false };
  }

  private waitDelay(ms: number, token: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.activeToken !== token) {
        resolve(false);
        return;
      }
      this.pendingTimer = this.setTimeoutFn(() => {
        this.pendingTimer = null;
        resolve(this.activeToken === token);
      }, ms);
    });
  }

  private playSingleSegment(url: string, token: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.activeToken !== token) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (this.currentAudio === audio) {
          this.currentAudio = null;
        }
        resolve(ok);
      };

      const audio = this.createAudio(url);
      this.currentAudio = audio;
      audio.onended = () => finish(true);
      audio.onerror = () => finish(false);

      try {
        const res = audio.play();
        if (res && typeof (res as Promise<void>).catch === 'function') {
          void (res as Promise<void>).catch(() => finish(false));
        }
      } catch {
        finish(false);
      }
    });
  }
}

// ============================================================================
// 4. Domain initial_prompt Builder (Small Entity Set Only — Never Full Answers)
// ============================================================================

export function buildLocalInitialPrompt(params: {
  servant: Pick<WikiServantDetail, 'name' | 'nameJp' | 'noblePhantasms' | 'activeSkills'>;
  groupType?: string;
  relatedNames?: string[];
  enabled: boolean;
}): { prompt: string | null; terms: string[] } {
  if (!params.enabled) {
    return { prompt: null, terms: [] };
  }

  const terms: string[] = [];
  const seen = new Set<string>();
  const pushTerm = (raw?: string | null) => {
    const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 36) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    terms.push(clean);
  };

  pushTerm(params.servant.nameJp || params.servant.name);

  const g = (params.groupType ?? '').toLowerCase();
  const isNpGroup = g.includes('np') || g.includes('noble') || g.includes('battle');
  const isSkillGroup = g.includes('skill') || g.includes('battle');

  const nps = params.servant.noblePhantasms ?? [];
  const npLimit = isNpGroup ? 2 : 1;
  for (const np of nps.slice(0, npLimit)) {
    pushTerm(np.originalName || np.name);
    if (np.ruby && np.ruby !== np.originalName && np.ruby !== np.name) {
      pushTerm(np.ruby);
    }
  }

  if (isSkillGroup || terms.length < 4) {
    const skills = params.servant.activeSkills ?? [];
    for (const sk of skills.slice(0, 3)) {
      pushTerm(sk.originalName || sk.name);
      if (terms.length >= 6) break;
    }
  }

  for (const rel of (params.relatedNames ?? []).slice(0, 3)) {
    pushTerm(rel);
    if (terms.length >= 8) break;
  }

  if (terms.length === 0) {
    return { prompt: null, terms: [] };
  }

  let prompt = terms.join('、');
  if (prompt.length > 180) {
    prompt = prompt.slice(0, 180);
  }
  return { prompt, terms };
}

// ============================================================================
// 5. Subtitle Resolution & Source Tagging (Upstream Always Protected)
// ============================================================================

export function resolveVoiceLineDisplay(params: {
  line: WikiVoiceLine;
  transcript?: VoiceTranscriptRecord | null;
  aiTranslatedZh?: string | null;
  activeModelId?: VoiceModelId | null;
  /** Optional community JP voice transcript resolved by Rust WikiLocalizationResolver. */
  communityVoice?: ResolvedVoiceTranscript | null;
  /** Optional resolved ZH subtitle field (`voice:<key>:subtitle`) from WikiLocalizationResolver. */
  resolvedZhField?: ResolvedTextField | null;
  /** Optional local manual Chinese override text (highest non-official priority). */
  manualZhText?: string | null;
  /** Preference when both local ASR and community JP transcript exist. */
  voiceJpPriority?: 'community_proofread_first' | 'local_asr_first';
  /** When false, disables community/AI overlay so player sees upstream/original text. */
  overlayEnabled?: boolean;
}): ResolvedVoiceLineDisplay {
  const {
    line,
    transcript,
    aiTranslatedZh,
    activeModelId,
    communityVoice,
    resolvedZhField,
    manualZhText,
    voiceJpPriority = 'community_proofread_first',
    overlayEnabled = true,
  } = params;

  const rawSub = (line.subtitle ?? '').trim();
  const explicitJp = (line.subtitleJp ?? '').trim();
  const explicitCn = (line.subtitleCn ?? '').trim();

  const upstreamJp = explicitJp || (rawSub && containsJapanese(rawSub) ? rawSub : '') || null;
  const upstreamCn = explicitCn || (rawSub && !containsJapanese(rawSub) ? rawSub : '') || null;
  const hasUpstreamJp = Boolean(upstreamJp);

  const smallResult: VoiceModelTranscript | null = transcript?.resultsByModel?.small ?? null;
  const kotobaResult: VoiceModelTranscript | null = transcript?.resultsByModel?.kotoba ?? null;
  const hasDualModelResults = Boolean(smallResult && kotobaResult);

  const pickAsrResult = (): VoiceModelTranscript | null => {
    if (!transcript) return null;
    const pref = transcript.preferredModelId;
    if (pref && transcript.resultsByModel[pref]) {
      return transcript.resultsByModel[pref];
    }
    if (activeModelId && transcript.resultsByModel[activeModelId]) {
      return transcript.resultsByModel[activeModelId];
    }
    if (kotobaResult) return kotobaResult;
    if (smallResult) return smallResult;
    const values = Object.values(transcript.resultsByModel);
    return values.length > 0 ? values[0] : null;
  };

  const selectedAsr = pickAsrResult();
  const manualRevText = transcript?.manualRevision?.text?.trim() || null;
  const hasManualRevision = Boolean(manualRevText);

  const communityText =
    overlayEnabled && communityVoice?.textJp?.trim() ? communityVoice.textJp.trim() : null;
  const isCommunitySource = Boolean(
    communityText &&
      communityVoice &&
      (communityVoice.provenance?.sourceKind === 'single_pack' ||
        communityVoice.provenance?.sourceKind === 'subscription' ||
        !communityVoice.provenance),
  );
  const communityTranscript: CommunityVoiceAlternative | null =
    communityText && communityVoice && isCommunitySource
      ? {
          textJp: communityText,
          origin: communityVoice.origin,
          sourceLabel:
            communityVoice.provenance?.sourceLabel ||
            tvoice('voiceAsr.line.sources.communityAsr', 'Community Transcript'),
          sourceId: communityVoice.provenance?.sourceId,
          author: communityVoice.provenance?.author ?? null,
          model: communityVoice.provenance?.model ?? null,
          updatedAt: communityVoice.provenance?.updatedAt ?? null,
          audioContentSha256: communityVoice.audioContentSha256,
          unreliable: communityVoice.unreliable,
          notes: communityVoice.notes,
        }
      : null;

  const communityAlternatives: CommunityVoiceAlternative[] = (
    communityVoice?.alternatives ?? []
  )
    .filter((alt) => Boolean(alt.textJp?.trim()))
    .map((alt) => ({
      textJp: alt.textJp.trim(),
      origin: alt.origin,
      sourceLabel: alt.sourceLabel,
      sourceId: alt.sourceId,
      author: alt.author ?? null,
      updatedAt: alt.updatedAt ?? null,
    }));

  const localAudioSha = (
    transcript?.audioContentSha256 ||
    selectedAsr?.audioContentSha256 ||
    ''
  )
    .trim()
    .toLowerCase();
  const communityAudioSha = (communityTranscript?.audioContentSha256 ?? '').trim().toLowerCase();
  const audioShaMismatch = Boolean(
    localAudioSha && communityAudioSha && localAudioSha !== communityAudioSha,
  );

  let displayJp: string | null = null;
  let jpSourceKind: ResolvedVoiceLineDisplay['jpSourceKind'] = null;
  let jpModelId: VoiceModelId | null = null;
  let jpProvenance: VoiceSourceProvenanceInfo | null = null;
  let unreliable = false;
  let unreliableReasons: string[] = [];

  const useCommunityJp = () => {
    if (!communityTranscript || !communityVoice) return;
    displayJp = communityTranscript.textJp;
    jpSourceKind =
      communityTranscript.origin === 'human_proofread' ? 'community_proofread' : 'community_asr';
    jpProvenance = {
      sourceLabel: communityTranscript.sourceLabel,
      sourceId: communityTranscript.sourceId,
      author: communityTranscript.author,
      model: communityTranscript.model,
      quality: communityVoice.provenance?.quality,
      origin: communityTranscript.origin,
      originUrl: communityVoice.provenance?.originUrl ?? null,
      updatedAt: communityTranscript.updatedAt,
    };
    unreliable = Boolean(communityTranscript.unreliable);
    unreliableReasons = communityTranscript.notes ? [communityTranscript.notes] : [];
  };

  const useLocalAsrJp = () => {
    if (!selectedAsr) return;
    displayJp = selectedAsr.text;
    jpModelId = selectedAsr.modelId === 'kotoba' ? 'kotoba' : 'small';
    jpSourceKind = jpModelId;
    jpProvenance = {
      sourceLabel: tvoice(`voiceAsr.models.${jpModelId}.title`, VOICE_MODEL_SPECS[jpModelId].titleEn),
      model: selectedAsr.modelVersion || VOICE_MODEL_SPECS[jpModelId].actualModelName,
      updatedAt: selectedAsr.createdAt,
    };
    unreliable = Boolean(selectedAsr.unreliable);
    unreliableReasons = Array.isArray(selectedAsr.unreliableReasons)
      ? [...selectedAsr.unreliableReasons]
      : [];
  };

  if (hasUpstreamJp) {
    // Upstream official Japanese subtitle is ALWAYS preserved and displayed directly.
    displayJp = upstreamJp;
    jpSourceKind = 'upstream';
    jpProvenance = { sourceLabel: tvoice('voiceAsr.provenance.officialSubtitle', 'Official Subtitle') };
  } else if (manualRevText) {
    displayJp = manualRevText;
    jpSourceKind = 'manual';
    jpModelId =
      selectedAsr?.modelId === 'kotoba'
        ? 'kotoba'
        : selectedAsr?.modelId === 'small'
          ? 'small'
          : null;
    jpProvenance = {
      sourceLabel: tvoice('voiceAsr.provenance.localManual', 'Local Manual Revision'),
      model: transcript?.manualRevision?.baseModelId
        ? String(transcript.manualRevision.baseModelId)
        : null,
      updatedAt: transcript?.manualRevision?.updatedAt ?? transcript?.updatedAt ?? null,
    };
  } else if (selectedAsr && communityTranscript) {
    // §2.2 B #3: Configurable preference when both local ASR and community transcript exist
    if (
      voiceJpPriority !== 'local_asr_first' &&
      communityTranscript.origin === 'human_proofread'
    ) {
      useCommunityJp();
    } else {
      useLocalAsrJp();
    }
  } else if (communityTranscript) {
    useCommunityJp();
  } else if (selectedAsr) {
    useLocalAsrJp();
  }

  let displayZh: string | null = null;
  let zhSourceKind: VoiceZhSourceKind | null = null;
  let zhProvenance: VoiceSourceProvenanceInfo | null = null;
  let zhStale = false;

  if (upstreamCn) {
    displayZh = upstreamCn;
    zhSourceKind = 'upstream';
    zhProvenance = { sourceLabel: tvoice('voiceAsr.provenance.officialText', 'Official') };
  } else if (overlayEnabled && manualZhText?.trim()) {
    displayZh = manualZhText.trim();
    zhSourceKind = 'local_manual';
    zhProvenance = { sourceLabel: tvoice('voiceAsr.provenance.localManual', 'Local Manual Revision') };
  } else if (overlayEnabled && resolvedZhField?.text?.trim()) {
    displayZh = resolvedZhField.text.trim();
    const prov = resolvedZhField.provenance;
    const sk = prov?.sourceKind;
    if (sk === 'local_manual') {
      zhSourceKind = 'local_manual';
    } else if (sk === 'local_ai') {
      zhSourceKind = 'ai';
    } else if (prov?.quality === 'human_proofread' || prov?.quality === 'ai_with_proofread') {
      zhSourceKind = 'community_proofread';
    } else {
      zhSourceKind = 'community_ai';
    }
    zhStale = Boolean(resolvedZhField.stale) && zhSourceKind !== 'local_manual';
    zhProvenance = prov
      ? {
          sourceLabel: prov.sourceLabel,
          sourceId: prov.sourceId,
          author: prov.author ?? null,
          model: prov.model ?? null,
          quality: prov.quality,
          origin: prov.origin,
          originUrl: prov.originUrl ?? null,
          updatedAt: prov.updatedAt ?? null,
          stale: zhStale,
        }
      : null;
  } else if (overlayEnabled && aiTranslatedZh && aiTranslatedZh.trim()) {
    displayZh = aiTranslatedZh.trim();
    zhSourceKind = 'ai';
    zhProvenance = { sourceLabel: tvoice('voiceAsr.provenance.localAi', 'Local AI Translation') };
  }

  const comparableCount =
    (smallResult ? 1 : 0) + (kotobaResult ? 1 : 0) + (communityTranscript ? 1 : 0);

  return {
    upstreamJp,
    upstreamCn,
    hasUpstreamJp,
    displayJp,
    jpSourceKind,
    jpModelId,
    jpProvenance,
    displayZh,
    zhSourceKind,
    zhProvenance,
    zhStale,
    communityTranscript,
    communityAlternatives,
    hasCommunityTranscript: Boolean(communityTranscript),
    audioShaMismatch,
    hasComparableSources: comparableCount >= 2 || Boolean(communityTranscript),
    unreliable,
    unreliableReasons,
    hasManualRevision,
    hasDualModelResults,
    smallResult,
    kotobaResult,
    canRestoreOriginal: !hasUpstreamJp && hasManualRevision && Boolean(selectedAsr),
  };
}

// ============================================================================
// 6. Optional Explicit Per-Line AI Translation (Only Approved Text + Terms)
// ============================================================================

function isLocalBaseUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return (
    lower.startsWith('http://localhost') ||
    lower.startsWith('http://127.0.0.1') ||
    lower.startsWith('http://[::1]')
  );
}

function resolveVoiceTranslateProvider(config: AiHostConfig): {
  provider: AiProviderConfig;
  model: string;
} {
  if (!config.enabled || !config.providers.length) {
    throw new VoiceAiNotConfiguredError();
  }
  const usable = config.providers.filter(
    (p) => p.baseUrl.trim() && (p.hasApiKey || isLocalBaseUrl(p.baseUrl)),
  );
  if (!usable.length) {
    throw new VoiceAiNotConfiguredError();
  }
  for (const sel of [config.executorModel, config.plannerModel]) {
    if (sel?.providerId) {
      const found = usable.find((p) => p.id === sel.providerId);
      if (found) {
        const model = sel.model?.trim() || found.model?.trim() || found.models?.[0]?.trim() || '';
        if (model) return { provider: found, model };
      }
    }
  }
  const first = usable[0];
  const model = first.model?.trim() || first.models?.[0]?.trim() || '';
  if (!model) {
    throw new VoiceAiNotConfiguredError();
  }
  return { provider: first, model };
}

export interface SingleVoiceAiTranslateDeps {
  loadConfig?: () => Promise<AiHostConfig>;
  callChat?: (params: {
    providerId: string;
    model: string;
    systemPrompt: string;
    userPrompt: string;
  }) => Promise<string>;
  fetchRecord?: (id: number, lang?: string) => Promise<WikiAiTranslationRecord | null>;
  saveRecord?: (record: WikiAiTranslationRecord, lang?: string) => Promise<WikiAiTranslationRecord>;
}

export function buildVoiceAiTranslationSystemPrompt(lang?: string | null): string {
  const code = normalizeWikiAiTargetLang(lang);
  if (code === 'ja-JP') {
    return '';
  }
  const targetMap: Record<
    Exclude<ReturnType<typeof normalizeWikiAiTargetLang>, 'ja-JP'>,
    { label: string; officialFirst: string; closingRule: string }
  > = {
    'zh-CN': {
      label: '简体中文 (zh-CN)',
      officialFirst: '优先采用 FGO 国服（简中）官方术语，其次参考 Mooncell 常用译名',
      closingRule: '最终输出语言必须严格为「简体中文 (zh-CN)」，仅输出译文正文，不要混杂日文、繁体中文或附加任何解释。',
    },
    'zh-TW': {
      label: '繁體中文 (zh-TW)',
      officialFirst: '优先采用 FGO 台服（繁中）官方术语，其次参考 Mooncell 繁中常用译名',
      closingRule: '最终输出语言必须严格为「繁體中文 (zh-TW)」，仅输出译文正文，不要混杂简体中文、日文或附加任何解释。',
    },
    'en-US': {
      label: 'English (en-US)',
      officialFirst: '优先采用 FGO 美服（NA）官方术语，其次参考 Atlas Academy / Mooncell 英文常用译名',
      closingRule: 'Final output language MUST be strictly English (en-US) only. Output ONLY the English translation with no Chinese, Japanese, or extra commentary.',
    },
    'ko-KR': {
      label: '한국어 (ko-KR)',
      officialFirst: '优先采用 FGO 韩服（KR）官方术语，其次参考 Mooncell / 社区常用译名',
      closingRule: '최종 출력 언어는 반드시 한국어(ko-KR)로만 작성하고 번역문 본문만 출력하세요（最终输出语言必须严格为韩语 ko-KR，不得混杂中文、日文或附加解释）。',
    },
  };
  const spec = targetMap[code];
  return [
    '你是资深 Fate/Grand Order (FGO) 从者语音翻译专家。',
    `请将玩家提供的单条日文角色台词准确、自然地翻译为 ${spec.label}：`,
    `1. 术语规范：${spec.officialFirst}；严格遵循用户提示中给出的从者名称与宝具专有名词。`,
    '2. 忠实还原角色的性格、口吻、敬语与文学美感，完整保留原有换行格式，不增删剧情内容。',
    `3. 最终输出语言要求：${spec.closingRule}`,
  ].join('\n');
}

/**
 * Translates a single approved Japanese voice line into the active global UI language (`i18n.language`)
 * on explicit player request. Sends ONLY the approved line text and minimal necessary FGO terminology.
 * When active language is `ja-JP`, returns a no-op without invoking AI or modifying cache.
 */
export async function translateSingleVoiceLineWithAi(params: {
  servant: Pick<WikiServantDetail, 'id' | 'name' | 'nameJp' | 'noblePhantasms'>;
  voiceKey: string;
  voiceName?: string;
  japaneseText: string;
  targetLanguage?: string;
  deps?: SingleVoiceAiTranslateDeps;
}): Promise<{
  translatedText: string;
  record: WikiAiTranslationRecord | null;
  sentUserPrompt: string;
  skipped?: boolean;
}> {
  const cleanJp = params.japaneseText.trim();
  if (!cleanJp) {
    throw new Error('VOICE_TRANSLATE_EMPTY_TEXT');
  }

  const targetLang = normalizeWikiAiTargetLang(params.targetLanguage);
  if (targetLang === 'ja-JP') {
    return {
      translatedText: cleanJp,
      record: null,
      sentUserPrompt: '',
      skipped: true,
    };
  }

  const config = params.deps?.loadConfig
    ? await params.deps.loadConfig()
    : await (await import('../../ai/aiHostBridge')).loadAiHostConfig();
  const { provider, model } = resolveVoiceTranslateProvider(config);

  const npTerms = (params.servant.noblePhantasms ?? [])
    .slice(0, 2)
    .map((np) => `${np.originalName || np.name}${np.name && np.name !== np.originalName ? `(${np.name})` : ''}`)
    .filter(Boolean);

  const targetLabelMap: Record<Exclude<typeof targetLang, 'ja-JP'>, string> = {
    'zh-CN': '简体中文 (zh-CN)',
    'zh-TW': '繁體中文 (zh-TW)',
    'en-US': 'English (en-US)',
    'ko-KR': '한국어 (ko-KR)',
  };
  const systemPrompt = buildVoiceAiTranslationSystemPrompt(targetLang);
  const userPrompt = [
    `Servant: ${params.servant.name}${params.servant.nameJp ? ` (${params.servant.nameJp})` : ''}`,
    npTerms.length > 0 ? `Terms: ${npTerms.join(', ')}` : '',
    params.voiceName ? `Line: ${params.voiceName}` : '',
    `Japanese:\n${cleanJp}`,
    `Output strictly in ${targetLabelMap[targetLang]} only.`,
  ]
    .filter(Boolean)
    .join('\n');

  const rawReply = params.deps?.callChat
    ? await params.deps.callChat({
        providerId: provider.id,
        model,
        systemPrompt,
        userPrompt,
      })
    : (
        await invoke<{ content: string }>('fgaa_ai_proxy_chat', {
          request: {
            requestId: `voice_tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            providerId: provider.id,
            model,
            temperature: 0.2,
            maxTokens: 512,
            timeoutMs: 45000,
            stream: false,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          },
        })
      ).content;

  const translatedText = rawReply.trim().replace(/^["「]|["」]$/g, '').trim() || rawReply.trim();
  const existing = await (
    params.deps?.fetchRecord ?? ((id, lang) => fetchAiTranslation('servant', id, lang))
  )(params.servant.id, targetLang);
  const nextRecord: WikiAiTranslationRecord = {
    kind: 'servant',
    id: params.servant.id,
    enabled: existing?.enabled ?? true,
    model,
    updatedAt: new Date().toISOString(),
    targetLang,
    fields: {
      ...(existing?.fields ?? {}),
      [`voice:${params.voiceKey}:subtitle`]: translatedText,
    },
    ...(existing?.manualFields ? { manualFields: { ...existing.manualFields } } : {}),
  };
  const saved = await (
    params.deps?.saveRecord ?? ((rec, lang) => saveAiTranslation(rec, lang))
  )(nextRecord, targetLang);

  return {
    translatedText,
    record: saved,
    sentUserPrompt: userPrompt,
  };
}
