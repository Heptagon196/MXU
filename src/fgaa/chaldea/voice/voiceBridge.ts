import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AiHostConfig, AiProviderConfig } from '../../ai/types';
import {
  fetchAiTranslation,
  saveAiTranslation,
  type WikiAiTranslationRecord,
  type WikiServantDetail,
  type WikiVoiceLine,
} from '../chaldeaDataStore';

const JAPANESE_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/;

function containsJapanese(text?: string | null): boolean {
  return Boolean(text && JAPANESE_KANA_RE.test(text));
}

export class VoiceAiNotConfiguredError extends Error {
  constructor(
    message = '尚未配置 AI 翻译模型，可在「设置 → AI 助手」配置；离线日语转写不受影响。',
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
  type VoiceSyncImportResult,
  type VoiceSyncPayload,
  type VoiceTranscribeLineInput,
  type VoiceTranscribeResult,
  type VoiceTranscriptRecord,
  type VoiceUpdateSettingsInput,
} from './types';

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
}): ResolvedVoiceLineDisplay {
  const { line, transcript, aiTranslatedZh, activeModelId } = params;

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

  let displayJp: string | null = null;
  let jpSourceKind: ResolvedVoiceLineDisplay['jpSourceKind'] = null;
  let jpModelId: VoiceModelId | null = null;
  let unreliable = false;
  let unreliableReasons: string[] = [];

  if (hasUpstreamJp) {
    // Upstream official Japanese subtitle is ALWAYS preserved and displayed directly.
    displayJp = upstreamJp;
    jpSourceKind = 'upstream';
  } else if (manualRevText) {
    displayJp = manualRevText;
    jpSourceKind = 'manual';
    jpModelId =
      selectedAsr?.modelId === 'kotoba'
        ? 'kotoba'
        : selectedAsr?.modelId === 'small'
          ? 'small'
          : null;
  } else if (selectedAsr) {
    displayJp = selectedAsr.text;
    jpModelId = selectedAsr.modelId === 'kotoba' ? 'kotoba' : 'small';
    jpSourceKind = jpModelId;
    unreliable = Boolean(selectedAsr.unreliable);
    unreliableReasons = Array.isArray(selectedAsr.unreliableReasons)
      ? [...selectedAsr.unreliableReasons]
      : [];
  }

  let displayZh: string | null = null;
  let zhSourceKind: 'upstream' | 'ai' | null = null;
  if (upstreamCn) {
    displayZh = upstreamCn;
    zhSourceKind = 'upstream';
  } else if (aiTranslatedZh && aiTranslatedZh.trim()) {
    displayZh = aiTranslatedZh.trim();
    zhSourceKind = 'ai';
  }

  return {
    upstreamJp,
    upstreamCn,
    hasUpstreamJp,
    displayJp,
    jpSourceKind,
    jpModelId,
    displayZh,
    zhSourceKind,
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
  fetchRecord?: (id: number) => Promise<WikiAiTranslationRecord | null>;
  saveRecord?: (record: WikiAiTranslationRecord) => Promise<WikiAiTranslationRecord>;
}

/**
 * Translates a single approved Japanese voice line into Chinese on explicit player request.
 * Sends ONLY the approved line text and minimal necessary FGO terminology (servant/NP names).
 */
export async function translateSingleVoiceLineWithAi(params: {
  servant: Pick<WikiServantDetail, 'id' | 'name' | 'nameJp' | 'noblePhantasms'>;
  voiceKey: string;
  voiceName?: string;
  japaneseText: string;
  deps?: SingleVoiceAiTranslateDeps;
}): Promise<{
  translatedText: string;
  record: WikiAiTranslationRecord;
  sentUserPrompt: string;
}> {
  const cleanJp = params.japaneseText.trim();
  if (!cleanJp) {
    throw new Error('VOICE_TRANSLATE_EMPTY_TEXT');
  }

  const config = params.deps?.loadConfig
    ? await params.deps.loadConfig()
    : await (await import('../../ai/aiHostBridge')).loadAiHostConfig();
  const { provider, model } = resolveVoiceTranslateProvider(config);

  const npTerms = (params.servant.noblePhantasms ?? [])
    .slice(0, 2)
    .map((np) => `${np.originalName || np.name}${np.name && np.name !== np.originalName ? `(${np.name})` : ''}`)
    .filter(Boolean);

  const systemPrompt =
    '你是 FGO 从者语音翻译助手。请将玩家提供的单条日文角色台词准确、自然地翻译为简体中文，仅输出中文译文，不要附加解释。';
  const userPrompt = [
    `从者：${params.servant.name}${params.servant.nameJp ? ` (${params.servant.nameJp})` : ''}`,
    npTerms.length > 0 ? `必要术语：${npTerms.join('、')}` : '',
    params.voiceName ? `语音条目：${params.voiceName}` : '',
    `待翻译日文：\n${cleanJp}`,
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
  const existing = await (params.deps?.fetchRecord ?? ((id) => fetchAiTranslation('servant', id)))(
    params.servant.id,
  );
  const nextRecord: WikiAiTranslationRecord = {
    kind: 'servant',
    id: params.servant.id,
    enabled: existing?.enabled ?? true,
    model,
    updatedAt: new Date().toISOString(),
    fields: {
      ...(existing?.fields ?? {}),
      [`voice:${params.voiceKey}:subtitle`]: translatedText,
    },
  };
  const saved = await (params.deps?.saveRecord ?? saveAiTranslation)(nextRecord);

  return {
    translatedText,
    record: saved,
    sentUserPrompt: userPrompt,
  };
}
