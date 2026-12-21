import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTaskCenter } from '../../src/fgaa/ai/longTaskCenter';
import type { AiPersistenceAdapter, JobCommitOutcome } from '../../src/fgaa/ai/aiPersistence';
import type { AiHostConfig, LongTaskRecord, ProfileScope } from '../../src/fgaa/ai/types';
import type {
  WikiAiTranslationRecord,
  WikiServantDetail,
  WikiServantLore,
  WikiVoiceLine,
} from '../../src/fgaa/chaldea/chaldeaDataStore';
import {
  VOICE_MODEL_SPECS,
  type VoiceAsrStatus,
  type VoiceModelId,
  type VoiceModelStatus,
  type VoiceTranscribeLineInput,
  type VoiceTranscribeResult,
  type VoiceTranscriptRecord,
} from '../../src/fgaa/chaldea/voice/types';
import {
  buildLocalInitialPrompt,
  buildPinnedModelUrl,
  createDefaultVoiceAsrStatus,
  MultiSegmentAudioPlayer,
  resetVoiceBridgeAdapter,
  resolveVoiceAudioPlan,
  resolveVoiceLineDisplay,
  setVoiceBridgeAdapter,
  translateSingleVoiceLineWithAi,
  validateCustomVoiceSourceUrl,
  VoiceAiNotConfiguredError,
  type PlayableAudioHandle,
  type VoiceBridgeAdapter,
} from '../../src/fgaa/chaldea/voice/voiceBridge';
import {
  bindServantVoiceBatchTask,
  findServantVoiceBatchTask,
  planVoiceBatch,
  VOICE_BATCH_DEFAULT_SCOPE,
  VoiceBatchRunner,
} from '../../src/fgaa/chaldea/voice/voiceBatchRunner';
import {
  exportVoiceTranscriptsForSync,
  findForbiddenVoiceSyncKeys,
  toHostVoiceSyncPayload,
  validateRemoteVoiceTranscriptPayload,
} from '../../src/fgaa/sync/syncAdapters';

function createMemoryPersistence(): AiPersistenceAdapter {
  const namespaces = new Map<string, string>();
  const keyOf = (scope: ProfileScope, ns: string) => `${scope.profileId}:${scope.region}:${ns}`;
  return {
    async loadNamespace(scope, ns) {
      return namespaces.get(keyOf(scope, ns)) ?? null;
    },
    async saveNamespace(scope, ns, content) {
      namespaces.set(keyOf(scope, ns), content);
    },
    async commitJob(scope, job, expectedPrevGeneration): Promise<JobCommitOutcome> {
      const k = keyOf(scope, 'jobs');
      const raw = namespaces.get(k);
      const env: { version: number; jobs: Record<string, LongTaskRecord> } = raw
        ? JSON.parse(raw)
        : { version: 1, jobs: {} };
      const existing = env.jobs[job.taskId];
      if (
        expectedPrevGeneration !== undefined &&
        existing &&
        (existing.generation ?? 0) !== expectedPrevGeneration
      ) {
        return {
          ok: false,
          generation: existing.generation ?? 0,
          reason: 'GENERATION_CONFLICT',
        };
      }
      env.jobs[job.taskId] = structuredClone(job);
      namespaces.set(k, JSON.stringify(env));
      return { ok: true, generation: job.generation ?? 0 };
    },
  };
}

function createSampleServant(): Pick<
  WikiServantDetail,
  'id' | 'name' | 'nameJp' | 'noblePhantasms' | 'activeSkills'
> {
  return {
    id: 100100,
    name: '阿尔托莉雅·潘德拉贡',
    nameJp: 'アルトリア・ペンドラゴン',
    noblePhantasms: [
      {
        id: 1001,
        slot: 1,
        strengthStatus: 2,
        priority: 1,
        card: 2,
        rank: 'A++',
        npTypeLabel: '对城宝具',
        npCategory: 'aoe',
        name: '誓约胜利之剑',
        originalName: '約束された勝利の剣',
        ruby: 'エクスカリバー',
        detail: '',
        npHits: 1,
        effects: [],
      },
    ],
    activeSkills: [
      {
        id: 1,
        slot: 1,
        strengthStatus: 1,
        priority: 1,
        name: '领导力',
        originalName: 'カリスマ',
        icon: null,
        coolDown: [7, 6, 5],
        detail: '',
        effects: [],
      },
      {
        id: 2,
        slot: 2,
        strengthStatus: 1,
        priority: 1,
        name: '魔力放出',
        originalName: '魔力放出',
        icon: null,
        coolDown: [7, 6, 5],
        detail: '',
        effects: [],
      },
    ],
  };
}

function createMockVoiceHost(options?: {
  failTrialLoadModelId?: VoiceModelId | null;
  transcribeHandler?: (input: VoiceTranscribeLineInput) => Promise<VoiceTranscribeResult>;
}): {
  bridge: VoiceBridgeAdapter;
  getState: () => VoiceAsrStatus;
  getTranscripts: (svtId: number) => Record<string, VoiceTranscriptRecord>;
  transcribeCalls: VoiceTranscribeLineInput[];
} {
  const state: VoiceAsrStatus = {
    ...createDefaultVoiceAsrStatus(),
    runtimeAvailable: true,
    availableStorageBytes: 5 * 1024 * 1024 * 1024,
    availableMemoryBytes: 8 * 1024 * 1024 * 1024,
    totalMemoryBytes: 16 * 1024 * 1024 * 1024,
  };
  const transcripts = new Map<number, Record<string, VoiceTranscriptRecord>>();
  const transcribeCalls: VoiceTranscribeLineInput[] = [];

  const getModel = (id: VoiceModelId): VoiceModelStatus => {
    const found = state.models.find((m) => m.id === id);
    if (!found) throw new Error(`UNKNOWN_MODEL:${id}`);
    return found;
  };

  const bridge: VoiceBridgeAdapter = {
    getStatus: async () => structuredClone(state),
    getDownloadSource: async () => structuredClone(state.downloadSource),
    setDownloadSource: async (config) => {
      state.downloadSource = {
        provider: config.provider,
        customBaseUrl: config.customBaseUrl ?? null,
        allowAutoFallback: false,
      };
      return structuredClone(state.downloadSource);
    },
    updateSettings: async (input) => {
      if (typeof input.defaultUseInitialPrompt === 'boolean') {
        state.defaultUseInitialPrompt = input.defaultUseInitialPrompt;
      }
      if (typeof input.idleUnloadSecs === 'number') {
        state.idleUnloadSecs = input.idleUnloadSecs;
      }
      return structuredClone(state);
    },
    downloadModel: async (input) => {
      const m = getModel(input.modelId);
      m.state = 'ready';
      m.installed = true;
      m.localBytes = m.expectedBytes;
      m.partialBytes = 0;
      m.sourceLabel = state.downloadSource.provider;
      if (input.activateAfterDownload) {
        for (const item of state.models) {
          item.active = item.id === input.modelId;
          item.loaded = item.id === input.modelId;
        }
        state.activeModelId = input.modelId;
        state.loadedModelId = input.modelId;
      }
      return structuredClone(m);
    },
    pauseDownload: async (modelId) => {
      const m = getModel(modelId);
      m.state = 'paused';
      if (m.partialBytes === 0) m.partialBytes = 1024 * 1024;
      return structuredClone(m);
    },
    cancelDownload: async (modelId, deletePartial = false) => {
      const m = getModel(modelId);
      if (deletePartial) {
        m.partialBytes = 0;
        m.state = 'not_downloaded';
      } else if (m.partialBytes > 0) {
        m.state = 'paused';
      } else {
        m.state = 'not_downloaded';
      }
      return structuredClone(m);
    },
    importModel: async (input) => {
      const m = getModel(input.modelId);
      m.state = 'ready';
      m.installed = true;
      m.localBytes = m.expectedBytes;
      m.sourceLabel = 'offline_import';
      if (input.activateAfterImport) {
        for (const item of state.models) {
          item.active = item.id === input.modelId;
          item.loaded = item.id === input.modelId;
        }
        state.activeModelId = input.modelId;
        state.loadedModelId = input.modelId;
      }
      return structuredClone(m);
    },
    selectModel: async (modelId) => {
      const previousModelId = state.activeModelId;
      if (modelId === null) {
        state.activeModelId = null;
        state.loadedModelId = null;
        for (const m of state.models) {
          m.active = false;
          m.loaded = false;
        }
        return { ok: true, activeModelId: null, previousModelId, error: null };
      }
      const target = getModel(modelId);
      if (!target.installed) {
        return {
          ok: false,
          activeModelId: previousModelId,
          previousModelId,
          error: 'MODEL_NOT_INSTALLED',
        };
      }
      if (options?.failTrialLoadModelId === modelId) {
        // Trial-load failed: keep previous active selection intact!
        return {
          ok: false,
          activeModelId: previousModelId,
          previousModelId,
          error: 'TRIAL_LOAD_FAILED: corrupted weight or OOM',
        };
      }
      for (const m of state.models) {
        m.active = m.id === modelId;
        m.loaded = m.id === modelId;
      }
      state.activeModelId = modelId;
      state.loadedModelId = modelId;
      return {
        ok: true,
        activeModelId: modelId,
        previousModelId,
        loadTimeMs: 320,
        error: null,
      };
    },
    deleteModel: async (modelId) => {
      const m = getModel(modelId);
      const wasActive = m.active;
      m.installed = false;
      m.active = false;
      m.loaded = false;
      m.state = 'not_downloaded';
      m.localBytes = 0;
      m.partialBytes = 0;
      if (wasActive) {
        // Returning to disabled state when active model is deleted without selecting another.
        state.activeModelId = null;
        state.loadedModelId = null;
      }
      // Saved transcripts are intentionally untouched!
      return structuredClone(state);
    },
    unloadModel: async () => {
      state.loadedModelId = null;
      for (const m of state.models) m.loaded = false;
      return true;
    },
    prepareAudio: async (input) => ({
      svtId: input.svtId,
      voiceKey: input.voiceKey,
      audioContentSha256: `sha_${input.voiceKey}`,
      totalDurationMs: 4200,
      segmentCount: input.audioAssets.length,
      cachedSegments: input.audioAssets.map((url, idx) => ({
        index: idx,
        url,
        cached: true,
        sizeBytes: 32000,
        delaySecs: input.delay?.[idx] ?? 0,
      })),
      failedSegments: [],
      allCached: true,
      isEmptyTrack: input.audioAssets.length === 0,
    }),
    buildPrompt: async () => ({ prompt: 'アルトリア・ペンドラゴン', terms: ['アルトリア・ペンドラゴン'] }),
    transcribeLine: async (input) => {
      transcribeCalls.push(structuredClone(input));
      if (options?.transcribeHandler) {
        const res = await options.transcribeHandler(input);
        const map = transcripts.get(input.svtId) ?? {};
        map[input.voiceKey] = structuredClone(res.entry);
        transcripts.set(input.svtId, map);
        return res;
      }
      const modelId = (input.modelId ?? state.activeModelId ?? 'small') as VoiceModelId;
      const now = new Date().toISOString();
      const map = transcripts.get(input.svtId) ?? {};
      const existing = map[input.voiceKey] ?? {
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        voiceIds: input.voiceIds ?? [input.voiceKey],
        audioContentSha256: `sha_${input.voiceKey}`,
        resultsByModel: {},
        preferredModelId: modelId,
        manualRevision: null,
        updatedAt: now,
      };
      const text = `[${modelId}] 問おう、あなたが私のマスターか (${input.voiceKey})`;
      const modelRes = {
        modelId,
        modelVersion: VOICE_MODEL_SPECS[modelId].revision,
        audioContentSha256: `sha_${input.voiceKey}`,
        text,
        unreliable: false,
        unreliableReasons: [],
        usedInitialPrompt: Boolean(input.useInitialPrompt),
        audioDurationMs: 3100,
        transcribeTimeMs: modelId === 'kotoba' ? 980 : 410,
        createdAt: now,
      };
      existing.resultsByModel[modelId] = modelRes;
      existing.preferredModelId = modelId;
      existing.updatedAt = now;
      map[input.voiceKey] = existing;
      transcripts.set(input.svtId, map);

      return {
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        modelId,
        modelVersion: modelRes.modelVersion,
        audioContentSha256: modelRes.audioContentSha256,
        text,
        unreliable: false,
        unreliableReasons: [],
        usedInitialPrompt: modelRes.usedInitialPrompt,
        initialPromptUsed: input.initialPromptOverride ?? null,
        fromCache: false,
        audioDurationMs: 3100,
        loadTimeMs: 250,
        transcribeTimeMs: modelRes.transcribeTimeMs,
        segmentCount: input.audioAssets.length,
        chunkCount: 1,
        failedAudioSegments: 0,
        lowMemoryWarning: false,
        createdAt: now,
        entry: structuredClone(existing),
      };
    },
    benchmark: async (input) => {
      const modelId = (input.modelId ?? state.activeModelId ?? 'small') as VoiceModelId;
      const rec = {
        modelId,
        modelVersion: VOICE_MODEL_SPECS[modelId].revision,
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        audioDurationMs: 3200,
        loadTimeMs: 420,
        transcribeTimeMs: 650,
        text: 'エクスカリバー！',
        unreliable: false,
        unreliableReasons: [],
        testedAt: new Date().toISOString(),
      };
      state.deviceBenchmarks[modelId] = rec;
      return rec;
    },
    cancelTranscription: async () => true,
    listTranscripts: async (svtId) => ({
      svtId,
      records: structuredClone(transcripts.get(svtId) ?? {}),
    }),
    saveRevision: async (input) => {
      const map = transcripts.get(input.svtId) ?? {};
      const now = new Date().toISOString();
      const existing = map[input.voiceKey];
      assert.ok(existing, 'existing transcript required');
      existing.manualRevision = {
        text: input.revisedText,
        baseModelId: input.baseModelId ?? existing.preferredModelId ?? null,
        updatedAt: now,
      };
      existing.updatedAt = now;
      return structuredClone(existing);
    },
    restoreOriginal: async (input) => {
      const map = transcripts.get(input.svtId) ?? {};
      const existing = map[input.voiceKey];
      assert.ok(existing, 'existing transcript required');
      existing.manualRevision = null;
      if (input.preferredModelId !== undefined) {
        existing.preferredModelId = input.preferredModelId;
      }
      existing.updatedAt = new Date().toISOString();
      return structuredClone(existing);
    },
    deleteTranscript: async (svtId, voiceKey) => {
      const map = transcripts.get(svtId);
      if (!map || !(voiceKey in map)) return false;
      delete map[voiceKey];
      return true;
    },
    exportSyncPayload: async () => ({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      records: [...transcripts.values()].flatMap((m) => Object.values(m).map((r) => structuredClone(r))),
    }),
    importSyncPayload: async (payload) => {
      let importedRecords = 0;
      const svts = new Set<number>();
      for (const rec of payload.records) {
        const map = transcripts.get(rec.svtId) ?? {};
        map[rec.voiceKey] = structuredClone(rec);
        transcripts.set(rec.svtId, map);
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

  return {
    bridge,
    getState: () => structuredClone(state),
    getTranscripts: (svtId) => structuredClone(transcripts.get(svtId) ?? {}),
    transcribeCalls,
  };
}

// ============================================================================
// Test 1: Pinned model specs & independent download source validation
// ============================================================================

test('voice ASR pinned model specs match design doc and custom source rejects non-HTTPS/credentials', () => {
  assert.equal(VOICE_MODEL_SPECS.small.filename, 'ggml-small-q5_1.bin');
  assert.equal(VOICE_MODEL_SPECS.small.expectedBytes, 190085487);
  assert.equal(
    VOICE_MODEL_SPECS.small.sha256,
    'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
  );
  assert.equal(VOICE_MODEL_SPECS.kotoba.filename, 'ggml-kotoba-whisper-v2.0-q5_0.bin');
  assert.equal(VOICE_MODEL_SPECS.kotoba.expectedBytes, 537819875);
  assert.equal(
    VOICE_MODEL_SPECS.kotoba.sha256,
    '4a3b92192b5d3578ff854a5876213e2e27af0c2d357492c2d14271e82c303658',
  );

  // Official, HF-Mirror (manual), and Custom HTTPS root preserve repo/revision/filename
  assert.equal(
    buildPinnedModelUrl('small', { provider: 'huggingface', allowAutoFallback: false }),
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin',
  );
  assert.equal(
    buildPinnedModelUrl('kotoba', { provider: 'hf_mirror', allowAutoFallback: false }),
    'https://hf-mirror.com/kotoba-tech/kotoba-whisper-v2.0-ggml/resolve/e3a0cf6a62b95911703cfb97d819292e058f12c3/ggml-kotoba-whisper-v2.0-q5_0.bin',
  );
  assert.equal(
    buildPinnedModelUrl('small', {
      provider: 'custom',
      customBaseUrl: 'https://mirror.example.org/hf/',
      allowAutoFallback: false,
    }),
    'https://mirror.example.org/hf/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin',
  );

  // Validation rejects HTTP, credentials, and query strings
  assert.equal(validateCustomVoiceSourceUrl('http://mirror.example.org').ok, false);
  assert.equal(validateCustomVoiceSourceUrl('https://user:pass@mirror.example.org').ok, false);
  assert.equal(validateCustomVoiceSourceUrl('https://mirror.example.org?token=123').ok, false);
  assert.equal(validateCustomVoiceSourceUrl('https://mirror.example.org/hf/').normalized, 'https://mirror.example.org/hf');
});

// ============================================================================
// Test 2: Download vs Use separation, coexistence, trial-load rollback & delete keeping captions
// ============================================================================

test('download-only vs download-and-use, coexistence switch rollback on trial-load failure, delete keeps captions', async () => {
  const host = createMockVoiceHost({ failTrialLoadModelId: 'kotoba' });
  setVoiceBridgeAdapter(host.bridge);
  try {
    // 1. Initial state: nothing downloaded or active (never auto-downloaded)
    const initial = await host.bridge.getStatus();
    assert.equal(initial.activeModelId, null);
    assert.equal(initial.models.every((m) => !m.installed && !m.active), true);
    assert.equal(initial.downloadSource.provider, 'huggingface');
    assert.equal(initial.downloadSource.allowAutoFallback, false);

    // 2. Download Small ONLY (download & use separated)
    const dlSmall = await host.bridge.downloadModel({
      modelId: 'small',
      activateAfterDownload: false,
    });
    assert.equal(dlSmall.installed, true);
    assert.equal(dlSmall.active, false);
    assert.equal((await host.bridge.getStatus()).activeModelId, null);

    // 3. Explicitly activate Small
    const selSmall = await host.bridge.selectModel('small');
    assert.equal(selSmall.ok, true);
    assert.equal(selSmall.activeModelId, 'small');

    // Produce a saved transcript so we can prove deletion preserves subtitles
    await host.bridge.transcribeLine({
      svtId: 100100,
      voiceKey: 'myroom_1',
      audioAssets: ['https://static.atlasacademy.io/JP/Audio/test_1.mp3'],
      modelId: 'small',
      useInitialPrompt: true,
    });

    // 4. Download Kotoba ONLY so both models coexist on disk
    const dlKotoba = await host.bridge.downloadModel({
      modelId: 'kotoba',
      activateAfterDownload: false,
    });
    assert.equal(dlKotoba.installed, true);
    assert.equal(dlKotoba.active, false);
    assert.equal((await host.bridge.getStatus()).activeModelId, 'small');

    // 5. Switch to Kotoba when trial-load fails -> must roll back to previous selection ('small')!
    const failedSwitch = await host.bridge.selectModel('kotoba');
    assert.equal(failedSwitch.ok, false);
    assert.equal(failedSwitch.activeModelId, 'small');
    assert.equal(failedSwitch.previousModelId, 'small');
    assert.equal((await host.bridge.getStatus()).activeModelId, 'small');

    // 6. Delete active model (Small) -> returns to unenabled state (null), while preserving saved subtitles!
    const afterDelete = await host.bridge.deleteModel('small');
    assert.equal(afterDelete.activeModelId, null);
    const smallAfter = afterDelete.models.find((m) => m.id === 'small');
    const kotobaAfter = afterDelete.models.find((m) => m.id === 'kotoba');
    assert.equal(smallAfter?.installed, false);
    assert.equal(kotobaAfter?.installed, true); // Coexisting model untouched

    const preserved = await host.bridge.listTranscripts(100100);
    assert.ok(preserved.records.myroom_1);
    assert.ok(preserved.records.myroom_1.resultsByModel.small.text.includes('問おう'));
  } finally {
    resetVoiceBridgeAdapter();
  }
});

// ============================================================================
// Test 3: Multi-segment audio delay playback & empty/failed segment handling
// ============================================================================

test('multi-segment audio playback honors delay order, reports segment errors, and handles empty tracks', async () => {
  // Empty track handling
  const emptyLine: WikiVoiceLine = {
    key: 'empty_1',
    name: '空音轨',
    subtitle: '',
    audioUrl: null,
    audioAssets: ['', '   '],
    delay: [0, 1],
  };
  const emptyPlan = resolveVoiceAudioPlan(emptyLine);
  assert.equal(emptyPlan.isEmptyTrack, true);
  assert.equal(emptyPlan.segments.length, 0);

  // Multi-segment track with delays and one failing middle segment
  const multiLine: WikiVoiceLine = {
    key: 'np_multi',
    name: '宝具语音',
    subtitle: '',
    audioUrl: 'https://audio.example/seg1.mp3',
    audioAssets: [
      'https://audio.example/seg1.mp3',
      'https://audio.example/seg2_fail.mp3',
      'https://audio.example/seg3.mp3',
    ],
    delay: [0, 1.5, 0.5],
  };
  const plan = resolveVoiceAudioPlan(multiLine);
  assert.equal(plan.isEmptyTrack, false);
  assert.equal(plan.segments.length, 3);
  assert.deepEqual(
    plan.segments.map((s) => s.delaySecs),
    [0, 1.5, 0.5],
  );

  const timeline: string[] = [];
  const segmentErrors: number[] = [];

  const player = new MultiSegmentAudioPlayer({
    setTimeoutFn: (cb, ms) => {
      timeline.push(`delay:${ms}`);
      cb();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: () => {},
    createAudio: (url): PlayableAudioHandle => {
      const handle: PlayableAudioHandle = {
        onended: null,
        onerror: null,
        pause() {
          timeline.push(`pause:${url}`);
        },
        play() {
          timeline.push(`play:${url}`);
          if (url.includes('fail')) {
            handle.onerror?.(new Error('NETWORK_404'));
          } else {
            handle.onended?.();
          }
        },
      };
      return handle;
    },
  });

  const emptyRes = await player.play(emptyLine.key, emptyPlan);
  assert.equal(emptyRes.emptyTrack, true);
  assert.equal(emptyRes.playedCount, 0);

  const multiRes = await player.play(multiLine.key, plan, {
    onSegmentError: (idx) => segmentErrors.push(idx),
  });
  assert.equal(multiRes.emptyTrack, false);
  assert.equal(multiRes.playedCount, 2);
  assert.equal(multiRes.failedCount, 1);
  assert.deepEqual(segmentErrors, [1]);
  assert.deepEqual(timeline, [
    'play:https://audio.example/seg1.mp3',
    'delay:1500',
    'play:https://audio.example/seg2_fail.mp3',
    'delay:500',
    'play:https://audio.example/seg3.mp3',
  ]);
});

// ============================================================================
// Test 4: Upstream JP direct display without model/AI + protection against overwrite
// ============================================================================

test('existing upstream Japanese displays directly without model or AI key and is never overwritten', () => {
  const lineWithUpstream: WikiVoiceLine = {
    key: 'battle_1',
    name: '战斗开始1',
    subtitle: 'さあ、参りましょう。',
    subtitleJp: 'さあ、参りましょう。',
    subtitleCn: '来吧，我们上吧。',
    audioUrl: 'https://audio.example/b1.mp3',
  };

  // Even if an ASR transcript + manual revision exist, upstream JP and upstream CN are protected!
  const fakeTranscript: VoiceTranscriptRecord = {
    svtId: 100100,
    voiceKey: 'battle_1',
    voiceIds: ['0_B010'],
    audioContentSha256: 'abc',
    resultsByModel: {
      small: {
        modelId: 'small',
        modelVersion: 'v1',
        audioContentSha256: 'abc',
        text: 'ASR 猜测文本',
        unreliable: false,
        unreliableReasons: [],
        usedInitialPrompt: true,
        audioDurationMs: 2000,
        transcribeTimeMs: 300,
        createdAt: '2026-01-01T00:00:00Z',
      },
    },
    manualRevision: {
      text: '试图覆盖上游的修订',
      baseModelId: 'small',
      updatedAt: '2026-01-01T00:01:00Z',
    },
    updatedAt: '2026-01-01T00:01:00Z',
  };

  const display = resolveVoiceLineDisplay({
    line: lineWithUpstream,
    transcript: fakeTranscript,
    aiTranslatedZh: 'AI 译文不应覆盖官方中文',
    activeModelId: null,
  });

  assert.equal(display.hasUpstreamJp, true);
  assert.equal(display.displayJp, 'さあ、参りましょう。');
  assert.equal(display.jpSourceKind, 'upstream');
  assert.equal(display.displayZh, '来吧，我们上吧。');
  assert.equal(display.zhSourceKind, 'upstream');
  assert.equal(display.unreliable, false);
});

// ============================================================================
// Test 5: Short shout unreliable warning + retry without prompt + compact initial_prompt
// ============================================================================

test('short shout marks unreliable and retries without initial_prompt cleanly', async () => {
  const servant = createSampleServant();

  // Prompt builder only emits a compact set of servant/NP/skill/related names, and disables cleanly
  const enabledPrompt = buildLocalInitialPrompt({
    servant,
    groupType: 'noblePhantasm',
    relatedNames: ['ギルガメッシュ'],
    enabled: true,
  });
  assert.ok(enabledPrompt.prompt);
  assert.ok(enabledPrompt.prompt.includes('アルトリア・ペンドラゴン'));
  assert.ok(enabledPrompt.prompt.includes('エクスカリバー'));
  assert.ok(enabledPrompt.prompt.includes('ギルガメッシュ'));
  assert.ok(enabledPrompt.prompt.length <= 180);

  const disabledPrompt = buildLocalInitialPrompt({
    servant,
    groupType: 'noblePhantasm',
    enabled: false,
  });
  assert.equal(disabledPrompt.prompt, null);
  assert.deepEqual(disabledPrompt.terms, []);

  // Mock host returns unreliable for prompted short shout, then reliable on promptless retry
  const host = createMockVoiceHost({
    transcribeHandler: async (input) => {
      const now = new Date().toISOString();
      const unreliable = Boolean(input.useInitialPrompt);
      const text = unreliable ? 'はっ！はっ！はっ！' : 'はっ！';
      const reasons = unreliable ? ['short_shout', 'suspected_repetition'] : [];
      const modelRec = {
        modelId: 'small',
        modelVersion: VOICE_MODEL_SPECS.small.revision,
        audioContentSha256: 'sha_shout',
        text,
        unreliable,
        unreliableReasons: reasons,
        usedInitialPrompt: Boolean(input.useInitialPrompt),
        audioDurationMs: 650,
        transcribeTimeMs: 180,
        createdAt: now,
      };
      const entry: VoiceTranscriptRecord = {
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        voiceIds: ['0_A010'],
        audioContentSha256: 'sha_shout',
        resultsByModel: { small: modelRec },
        preferredModelId: 'small',
        manualRevision: null,
        updatedAt: now,
      };
      return {
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        modelId: 'small',
        modelVersion: modelRec.modelVersion,
        audioContentSha256: 'sha_shout',
        text,
        unreliable,
        unreliableReasons: reasons,
        usedInitialPrompt: modelRec.usedInitialPrompt,
        initialPromptUsed: input.initialPromptOverride ?? null,
        fromCache: false,
        audioDurationMs: 650,
        loadTimeMs: 100,
        transcribeTimeMs: 180,
        segmentCount: 1,
        chunkCount: 1,
        failedAudioSegments: 0,
        lowMemoryWarning: false,
        createdAt: now,
        entry,
      };
    },
  });

  const shoutLine: WikiVoiceLine = {
    key: 'attack_1',
    name: '攻击1',
    subtitle: '',
    audioUrl: 'https://audio.example/a1.mp3',
  };

  // First attempt with prompt -> marked unreliable
  const firstRes = await host.bridge.transcribeLine({
    svtId: servant.id,
    voiceKey: shoutLine.key,
    audioAssets: ['https://audio.example/a1.mp3'],
    modelId: 'small',
    useInitialPrompt: true,
    initialPromptOverride: enabledPrompt.prompt,
  });
  const firstDisplay = resolveVoiceLineDisplay({
    line: shoutLine,
    transcript: firstRes.entry,
    activeModelId: 'small',
  });
  assert.equal(firstDisplay.unreliable, true);
  assert.equal(firstDisplay.jpSourceKind, 'small');
  assert.notEqual(firstDisplay.jpSourceKind, 'upstream');
  assert.deepEqual(firstDisplay.unreliableReasons, ['short_shout', 'suspected_repetition']);

  // Retry without prompt -> passes useInitialPrompt: false, clears unreliable
  const retryRes = await host.bridge.transcribeLine({
    svtId: servant.id,
    voiceKey: shoutLine.key,
    audioAssets: ['https://audio.example/a1.mp3'],
    modelId: 'small',
    useInitialPrompt: false,
    initialPromptOverride: null,
    forceRetranscribe: true,
  });
  assert.equal(host.transcribeCalls[1].useInitialPrompt, false);
  assert.equal(host.transcribeCalls[1].initialPromptOverride, null);
  const retryDisplay = resolveVoiceLineDisplay({
    line: shoutLine,
    transcript: retryRes.entry,
    activeModelId: 'small',
  });
  assert.equal(retryDisplay.unreliable, false);
  assert.equal(retryDisplay.displayJp, 'はっ！');
});

// ============================================================================
// Test 6: Dual-model comparison, manual revision & restore, explicit per-line AI translation
// ============================================================================

test('dual-model comparison, manual revision/restore without touching upstream, and opt-in AI translation', async () => {
  const host = createMockVoiceHost();
  await host.bridge.downloadModel({ modelId: 'small', activateAfterDownload: true });
  await host.bridge.downloadModel({ modelId: 'kotoba', activateAfterDownload: false });

  const missingLine: WikiVoiceLine = {
    key: 'bond_5',
    name: '羁绊5',
    subtitle: '',
    audioUrl: 'https://audio.example/bond5.mp3',
  };

  // Transcribe with both Small and Kotoba
  await host.bridge.transcribeLine({
    svtId: 100100,
    voiceKey: missingLine.key,
    audioAssets: ['https://audio.example/bond5.mp3'],
    modelId: 'small',
    useInitialPrompt: true,
  });
  const kotobaRes = await host.bridge.transcribeLine({
    svtId: 100100,
    voiceKey: missingLine.key,
    audioAssets: ['https://audio.example/bond5.mp3'],
    modelId: 'kotoba',
    useInitialPrompt: true,
  });

  const dualDisplay = resolveVoiceLineDisplay({
    line: missingLine,
    transcript: kotobaRes.entry,
    activeModelId: 'kotoba',
  });
  assert.equal(dualDisplay.hasDualModelResults, true);
  assert.ok(dualDisplay.smallResult?.text.includes('[small]'));
  assert.ok(dualDisplay.kotobaResult?.text.includes('[kotoba]'));
  assert.equal(dualDisplay.jpSourceKind, 'kotoba');

  // Manual edit revision
  const revised = await host.bridge.saveRevision({
    svtId: 100100,
    voiceKey: missingLine.key,
    revisedText: '手動で修正した台詞です。',
    baseModelId: 'kotoba',
  });
  const revisedDisplay = resolveVoiceLineDisplay({
    line: missingLine,
    transcript: revised,
    activeModelId: 'kotoba',
  });
  assert.equal(revisedDisplay.jpSourceKind, 'manual');
  assert.equal(revisedDisplay.displayJp, '手動で修正した台詞です。');
  assert.equal(revisedDisplay.canRestoreOriginal, true);

  // Restore ASR original (choosing small)
  const restored = await host.bridge.restoreOriginal({
    svtId: 100100,
    voiceKey: missingLine.key,
    preferredModelId: 'small',
  });
  const restoredDisplay = resolveVoiceLineDisplay({
    line: missingLine,
    transcript: restored,
    activeModelId: 'kotoba',
  });
  assert.equal(restoredDisplay.jpSourceKind, 'small');
  assert.equal(restoredDisplay.hasManualRevision, false);
  assert.ok(restoredDisplay.displayJp?.includes('[small]'));

  // Explicit AI translation fails cleanly with AiNotConfiguredError when AI is not configured
  const servant = createSampleServant();
  await assert.rejects(
    () =>
      translateSingleVoiceLineWithAi({
        servant,
        voiceKey: missingLine.key,
        voiceName: missingLine.name,
        japaneseText: restoredDisplay.displayJp!,
        deps: {
          loadConfig: async (): Promise<AiHostConfig> => ({
            version: 1,
            enabled: false,
            providers: [],
            plannerModel: null,
            executorModel: null,
            maxToolRounds: 8,
            maxSimulationsPerRequest: 60,
            enableExternalMcp: false,
          }),
        },
      }),
    VoiceAiNotConfiguredError,
  );

  // Explicit AI translation when configured sends ONLY approved text & compact terms
  let savedAiRec: WikiAiTranslationRecord | null = null;
  let capturedPrompt = '';
  const trResult = await translateSingleVoiceLineWithAi({
    servant,
    voiceKey: missingLine.key,
    voiceName: missingLine.name,
    japaneseText: '問おう、あなたが私のマスターか。',
    deps: {
      loadConfig: async (): Promise<AiHostConfig> => ({
        version: 1,
        enabled: true,
        providers: [
          {
            id: 'local',
            name: 'Local',
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'qwen-test',
            models: ['qwen-test'],
            allowAccountSummary: false,
            supportsTools: true,
            supportsVision: false,
            hasApiKey: false,
            apiKeyHint: null,
          },
        ],
        plannerModel: null,
        executorModel: { providerId: 'local', model: 'qwen-test' },
        maxToolRounds: 8,
        maxSimulationsPerRequest: 60,
        enableExternalMcp: false,
      }),
      callChat: async ({ userPrompt }) => {
        capturedPrompt = userPrompt;
        return '试问，你就是我的御主吗？';
      },
      fetchRecord: async () => null,
      saveRecord: async (rec) => {
        savedAiRec = rec;
        return rec;
      },
    },
  });
  assert.equal(trResult.translatedText, '试问，你就是我的御主吗？');
  assert.ok(capturedPrompt.includes('問おう、あなたが私のマスターか。'));
  assert.ok(savedAiRec);
  assert.equal(savedAiRec!.fields['voice:bond_5:subtitle'], '试问，你就是我的御主吗？');

  const withAiZh = resolveVoiceLineDisplay({
    line: missingLine,
    transcript: restored,
    aiTranslatedZh: savedAiRec!.fields['voice:bond_5:subtitle'],
  });
  assert.equal(withAiZh.displayZh, '试问，你就是我的御主吗？');
  assert.equal(withAiZh.zhSourceKind, 'ai');
});

// ============================================================================
// Test 7: Batch completion via LongTaskCenter (pause, restart checkpoint recovery, no recompute on model switch)
// ============================================================================

test('batch completion uses LongTaskCenter serially with pause/restart checkpoint resume and no model-switch recompute', async () => {
  const persistence = createMemoryPersistence();
  const scope: ProfileScope = { profileId: 'chaldea-wiki', region: 'JP' };
  const taskCenter1 = new LongTaskCenter({ persistence });
  const servant = createSampleServant();

  const lore: WikiServantLore = {
    id: servant.id,
    sourceRegion: 'JP',
    comments: [],
    voiceGroups: [
      {
        groupType: 'myroom',
        label: '个人空间',
        lines: [
          {
            key: 'line_upstream_ok',
            name: '已有日文',
            subtitle: 'すでに日本語があります。',
            subtitleJp: 'すでに日本語があります。',
            audioUrl: 'https://audio.example/u1.mp3',
          },
          {
            key: 'line_no_audio',
            name: '缺音频',
            subtitle: '',
            audioUrl: null,
            audioAssets: [],
          },
          {
            key: 'line_cached_small',
            name: '已缓存',
            subtitle: '',
            audioUrl: 'https://audio.example/c1.mp3',
          },
          {
            key: 'line_miss_1',
            name: '缺失1',
            subtitle: '',
            audioUrl: 'https://audio.example/m1.mp3',
          },
          {
            key: 'line_miss_2',
            name: '缺失2',
            subtitle: '',
            audioUrl: 'https://audio.example/m2.mp3',
          },
          {
            key: 'line_miss_3',
            name: '缺失3',
            subtitle: '',
            audioUrl: 'https://audio.example/m3.mp3',
          },
        ],
      },
    ],
  };

  const preExistingTranscripts: Record<string, VoiceTranscriptRecord> = {
    line_cached_small: {
      svtId: servant.id,
      voiceKey: 'line_cached_small',
      voiceIds: ['c1'],
      audioContentSha256: 'sha_c1',
      resultsByModel: {
        small: {
          modelId: 'small',
          modelVersion: VOICE_MODEL_SPECS.small.revision,
          audioContentSha256: 'sha_c1',
          text: 'キャッシュ済み字幕',
          unreliable: false,
          unreliableReasons: [],
          usedInitialPrompt: true,
          audioDurationMs: 2500,
          transcribeTimeMs: 320,
          createdAt: '2026-01-01T00:00:00Z',
        },
      },
      preferredModelId: 'small',
      manualRevision: null,
      updatedAt: '2026-01-01T00:00:00Z',
    },
  };

  // Even after switching activeModelId to 'kotoba', planVoiceBatch MUST NOT trigger recompute on cached lines!
  const plan = planVoiceBatch({
    lore,
    existingTranscripts: preExistingTranscripts,
    activeModelId: 'kotoba',
  });
  assert.equal(plan.missingJpItems.length, 5);
  assert.equal(plan.missingAudioItems.length, 1);
  assert.equal(plan.runnableMissingJpItems.length, 4);
  assert.deepEqual(plan.defaultSelectedKeys, ['line_miss_1', 'line_miss_2', 'line_miss_3']);

  // Phase 1: Start batch, pause after line_miss_1 completes
  const processedOrder: string[] = [];
  let runner1Ref: VoiceBatchRunner | null = null;
  let capturedTaskId = '';

  const host = createMockVoiceHost({
    transcribeHandler: async (input) => {
      processedOrder.push(input.voiceKey);
      const now = new Date().toISOString();
      const entry: VoiceTranscriptRecord = {
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        voiceIds: [input.voiceKey],
        audioContentSha256: `sha_${input.voiceKey}`,
        resultsByModel: {
          kotoba: {
            modelId: 'kotoba',
            modelVersion: VOICE_MODEL_SPECS.kotoba.revision,
            audioContentSha256: `sha_${input.voiceKey}`,
            text: `転記結果:${input.voiceKey}`,
            unreliable: false,
            unreliableReasons: [],
            usedInitialPrompt: Boolean(input.useInitialPrompt),
            audioDurationMs: 2000,
            transcribeTimeMs: 500,
            createdAt: now,
          },
        },
        preferredModelId: 'kotoba',
        manualRevision: null,
        updatedAt: now,
      };
      if (input.voiceKey === 'line_miss_1' && input.taskId) {
        capturedTaskId = input.taskId;
        // Request pause while first line is finishing -> must save checkpoint and stop before line_miss_2!
        runner1Ref?.pauseTask(input.taskId);
      }
      return {
        svtId: input.svtId,
        voiceKey: input.voiceKey,
        modelId: 'kotoba',
        modelVersion: VOICE_MODEL_SPECS.kotoba.revision,
        audioContentSha256: `sha_${input.voiceKey}`,
        text: `転記結果:${input.voiceKey}`,
        unreliable: false,
        unreliableReasons: [],
        usedInitialPrompt: Boolean(input.useInitialPrompt),
        initialPromptUsed: input.initialPromptOverride ?? null,
        fromCache: false,
        audioDurationMs: 2000,
        loadTimeMs: 100,
        transcribeTimeMs: 500,
        segmentCount: 1,
        chunkCount: 1,
        failedAudioSegments: 0,
        lowMemoryWarning: false,
        createdAt: now,
        entry,
      };
    },
  });

  const runner1 = new VoiceBatchRunner({ taskCenter: taskCenter1, bridge: host.bridge });
  runner1Ref = runner1;

  const outcome1 = await runner1.runBatch({
    servant,
    lore,
    modelId: 'kotoba',
    selectedLineKeys: plan.defaultSelectedKeys,
    useInitialPrompt: true,
    existingTranscripts: preExistingTranscripts,
    scope,
  });

  assert.equal(outcome1.status, 'paused');
  assert.deepEqual(outcome1.completedKeys, ['line_miss_1']);
  assert.deepEqual(processedOrder, ['line_miss_1']);
  assert.ok(capturedTaskId);

  // Phase 2: Simulate full app restart -> fresh LongTaskCenter hydrated from persistence!
  const taskCenter2 = new LongTaskCenter({ persistence });
  const hydratedCount = await taskCenter2.hydrateFromPersistence(scope);
  assert.equal(hydratedCount, 1);

  const recoveredTask = findServantVoiceBatchTask(taskCenter2, servant.id, scope);
  assert.ok(recoveredTask);
  assert.equal(recoveredTask.taskId, outcome1.taskId);
  assert.equal(recoveredTask.status, 'paused');
  assert.deepEqual(recoveredTask.checkpoint?.completedUnitIds, ['line_miss_1']);

  const runner2 = new VoiceBatchRunner({ taskCenter: taskCenter2, bridge: host.bridge });
  const outcome2 = await runner2.runBatch({
    servant,
    lore,
    modelId: 'kotoba',
    selectedLineKeys: plan.defaultSelectedKeys,
    useInitialPrompt: true,
    existingTranscripts: preExistingTranscripts,
    existingTaskId: recoveredTask.taskId,
    scope,
  });

  assert.equal(outcome2.status, 'completed');
  assert.deepEqual(outcome2.completedKeys, ['line_miss_1', 'line_miss_2', 'line_miss_3']);
  // line_miss_1 was NOT re-executed after restart!
  assert.deepEqual(processedOrder, ['line_miss_1', 'line_miss_2', 'line_miss_3']);
});

// ============================================================================
// Test 8: WebDAV voice sync exports ONLY text & revisions, excluding models/audio/progress
// ============================================================================

test('WebDAV voice sync adapter keeps only saved text & revisions and rejects models/audio/progress', () => {
  const dirtyRecord = {
    svtId: 100100,
    voiceKey: 'myroom_2',
    voiceIds: ['0_M020'],
    audioContentSha256: 'deadbeef',
    // Simulate accidental local-only fields that must NEVER be exported
    localPath: 'C:\\Users\\player\\models\\ggml-small-q5_1.bin',
    audioAssets: ['https://static.atlasacademy.io/JP/Audio/secret.mp3'],
    audioBase64: 'SUQzAwAAAA==',
    taskId: 'aitask_99',
    checkpoint: { cursor: 'line_2' },
    resultsByModel: {
      small: {
        modelId: 'small',
        modelVersion: VOICE_MODEL_SPECS.small.revision,
        audioContentSha256: 'deadbeef',
        text: 'マスター、少し休まれてはいかがですか。',
        unreliable: false,
        unreliableReasons: [],
        usedInitialPrompt: true,
        audioDurationMs: 3100,
        transcribeTimeMs: 420,
        loadTimeMs: 250,
        createdAt: '2026-06-01T10:00:00Z',
      },
    },
    preferredModelId: 'small',
    manualRevision: {
      text: 'マスター、少し休まれてはいかがでしょうか。',
      baseModelId: 'small',
      updatedAt: '2026-06-01T10:05:00Z',
    },
    updatedAt: '2026-06-01T10:05:00Z',
  } as unknown as VoiceTranscriptRecord;

  const exported = exportVoiceTranscriptsForSync([dirtyRecord], '2026-06-01T10:06:00Z');
  assert.equal(exported.schemaVersion, 1);
  assert.equal(exported.records.length, 1);
  assert.deepEqual(findForbiddenVoiceSyncKeys(exported), []);

  const rec = exported.records[0];
  assert.equal(rec.resultsByModel.small.text, 'マスター、少し休まれてはいかがですか。');
  assert.equal(rec.manualRevision?.text, 'マスター、少し休まれてはいかがでしょうか。');
  assert.equal('localPath' in rec, false);
  assert.equal('audioAssets' in rec, false);
  assert.equal('audioBase64' in rec, false);
  assert.equal('taskId' in rec, false);
  assert.equal('checkpoint' in rec, false);
  assert.equal('loadTimeMs' in rec.resultsByModel.small, false);

  // Remote validation accepts clean payload and converts back to host payload
  const validated = validateRemoteVoiceTranscriptPayload(exported);
  const hostPayload = toHostVoiceSyncPayload(validated);
  assert.equal(hostPayload.records.length, 1);
  assert.equal(hostPayload.records[0].manualRevision?.text, 'マスター、少し休まれてはいかがでしょうか。');

  // Remote validation rejects rogue payload carrying model weights, raw audio, or LongTask progress
  assert.throws(
    () =>
      validateRemoteVoiceTranscriptPayload({
        schemaVersion: 1,
        exportedAt: '2026-06-01T10:06:00Z',
        records: [
          {
            ...rec,
            audioBytes: 'AAAA',
          },
        ],
      }),
    /VOICE_SYNC_FORBIDDEN_KEYS/,
  );

  assert.throws(
    () =>
      validateRemoteVoiceTranscriptPayload({
        schemaVersion: 1,
        exportedAt: '2026-06-01T10:06:00Z',
        records: [
          {
            ...rec,
            modelPath: '/models/ggml-small.bin',
          },
        ],
      }),
    /VOICE_SYNC_FORBIDDEN_KEYS/,
  );

  assert.throws(
    () =>
      validateRemoteVoiceTranscriptPayload({
        schemaVersion: 1,
        exportedAt: '2026-06-01T10:06:00Z',
        records: [
          {
            ...rec,
            progressCard: { status: 'running' },
          },
        ],
      }),
    /VOICE_SYNC_FORBIDDEN_KEYS/,
  );
});

// ============================================================================
// Test 9: Regression — bindServantVoiceBatchTask hydrates on restart & clears on servant switch;
//         cancelDownload(id, true) clears partial bytes while pause preserves them
// ============================================================================

test('bindServantVoiceBatchTask hydrates persisted tasks on restart, resets on servant switch, and cancel clears partial bytes', async () => {
  const persistence = createMemoryPersistence();
  const centerBeforeRestart = new LongTaskCenter({ persistence });
  await centerBeforeRestart.submitJob({
    taskId: 'voice_batch_svt100100',
    jobType: 'generic_job',
    title: '语音补全 · 阿尔托莉雅',
    scope: VOICE_BATCH_DEFAULT_SCOPE,
    sessionScope: 'recovery',
    modelLabel: 'Small · 均衡',
    dataScopeSummary: '3 条',
    inputSnapshot: {
      kind: 'servant_voice_batch',
      svtId: 100100,
      servantName: '阿尔托莉雅',
      modelId: 'small',
      lineKeys: ['m1', 'm2', 'm3'],
      useInitialPrompt: true,
      offlineOnly: false,
    },
    total: 3,
    unit: '条',
  });
  centerBeforeRestart.requestPause('voice_batch_svt100100');

  // Fresh LongTaskCenter simulating cold app restart (empty in-memory map)
  const restartedCenter = new LongTaskCenter({ persistence });
  const observedSvt1: Array<string | null> = [];
  const unbindSvt1 = bindServantVoiceBatchTask({
    taskCenter: restartedCenter,
    svtId: 100100,
    onChange: (task) => observedSvt1.push(task?.taskId ?? null),
  });

  // Allow microtask hydration promise to settle
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(observedSvt1[observedSvt1.length - 1], 'voice_batch_svt100100');
  unbindSvt1();

  // Switching to another servant (200200) must immediately clear stale batch state to null
  const observedSvt2: Array<string | null> = [];
  const unbindSvt2 = bindServantVoiceBatchTask({
    taskCenter: restartedCenter,
    svtId: 200200,
    onChange: (task) => observedSvt2.push(task?.taskId ?? null),
  });
  assert.equal(observedSvt2[0], null);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(observedSvt2[observedSvt2.length - 1], null);
  unbindSvt2();

  // Pause preserves partial bytes; Cancel with deletePartial=true removes .part and resets to not_downloaded
  const host = createMockVoiceHost();
  const paused = await host.bridge.pauseDownload('small');
  assert.equal(paused.state, 'paused');
  assert.ok(paused.partialBytes > 0);

  const cancelled = await host.bridge.cancelDownload('small', true);
  assert.equal(cancelled.state, 'not_downloaded');
  assert.equal(cancelled.partialBytes, 0);
});
