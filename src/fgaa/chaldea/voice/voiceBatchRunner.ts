import i18n from 'i18next';
import { LongTaskCenter } from '../../ai/longTaskCenter';
import type { LongTaskRecord, ProfileScope } from '../../ai/types';
import type { WikiServantDetail, WikiServantLore, WikiVoiceLine } from '../chaldeaDataStore';
import { VOICE_MODEL_SPECS, type VoiceModelId, type VoiceTranscribeResult, type VoiceTranscriptRecord } from './types';
import {
  buildLocalInitialPrompt,
  getVoiceBridge,
  resolveVoiceAudioPlan,
  resolveVoiceLineDisplay,
  type VoiceBridgeAdapter,
} from './voiceBridge';

export const VOICE_BATCH_STEP_ID = 'voice_batch_transcribe';
export const VOICE_BATCH_DEFAULT_SCOPE: ProfileScope = {
  profileId: 'chaldea-wiki',
  region: 'JP',
};

export interface PlannedVoiceLineItem {
  line: WikiVoiceLine;
  groupType: string;
  groupLabel: string;
  hasUpstreamJp: boolean;
  hasAudio: boolean;
  hasAnyCachedTranscript: boolean;
  hasActiveModelTranscript: boolean;
  hasCommunityTranscript: boolean;
}

export interface VoiceBatchPlan {
  svtId: number;
  allItems: PlannedVoiceLineItem[];
  missingJpItems: PlannedVoiceLineItem[];
  runnableMissingJpItems: PlannedVoiceLineItem[];
  missingAudioItems: PlannedVoiceLineItem[];
  cachedSkippedItems: PlannedVoiceLineItem[];
  communitySkippedItems: PlannedVoiceLineItem[];
  /**
   * Default selection: missing upstream JP + has audio + not already cached
   * + not already covered by community JP transcript (unless `includeCommunityCovered` is true).
   */
  defaultSelectedKeys: string[];
}

export function planVoiceBatch(params: {
  lore: WikiServantLore;
  existingTranscripts?: Record<string, VoiceTranscriptRecord>;
  activeModelId?: VoiceModelId | null;
  /** Stable `voiceKey` set already covered by available community JP transcripts. */
  communityVoiceKeys?: ReadonlySet<string> | readonly string[] | null;
  /** When true, includes community-covered lines in `defaultSelectedKeys` for local review/comparison. */
  includeCommunityCovered?: boolean;
}): VoiceBatchPlan {
  const existing = params.existingTranscripts ?? {};
  const communitySet: ReadonlySet<string> = !params.communityVoiceKeys
    ? new Set()
    : Array.isArray(params.communityVoiceKeys)
      ? new Set(params.communityVoiceKeys)
      : (params.communityVoiceKeys as ReadonlySet<string>);
  const includeCommunityCovered = Boolean(params.includeCommunityCovered);
  const allItems: PlannedVoiceLineItem[] = [];

  for (const group of params.lore.voiceGroups) {
    for (const line of group.lines) {
      const display = resolveVoiceLineDisplay({
        line,
        transcript: existing[line.key] ?? null,
        activeModelId: params.activeModelId ?? null,
      });
      const plan = resolveVoiceAudioPlan(line);
      const rec = existing[line.key];
      const hasAnyCachedTranscript = Boolean(
        rec &&
          (rec.manualRevision?.text?.trim() ||
            Object.values(rec.resultsByModel).some((r) => Boolean(r.text?.trim()) && !r.unreliable)),
      );
      const hasActiveModelTranscript = Boolean(
        params.activeModelId &&
          rec?.resultsByModel?.[params.activeModelId] &&
          !rec.resultsByModel[params.activeModelId].unreliable,
      );
      const hasCommunityTranscript = communitySet.has(line.key);

      allItems.push({
        line,
        groupType: line.groupType || group.groupType,
        groupLabel: group.label,
        hasUpstreamJp: display.hasUpstreamJp,
        hasAudio: !plan.isEmptyTrack,
        hasAnyCachedTranscript,
        hasActiveModelTranscript,
        hasCommunityTranscript,
      });
    }
  }

  const missingJpItems = allItems.filter((item) => !item.hasUpstreamJp);
  const runnableMissingJpItems = missingJpItems.filter((item) => item.hasAudio);
  const missingAudioItems = missingJpItems.filter((item) => !item.hasAudio);
  const cachedSkippedItems = runnableMissingJpItems.filter((item) => item.hasAnyCachedTranscript);
  const communitySkippedItems = runnableMissingJpItems.filter(
    (item) => !item.hasAnyCachedTranscript && item.hasCommunityTranscript,
  );
  // Switching models does NOT trigger bulk recomputation of already cached lines.
  // Lines with available community JP transcript are skipped by default unless explicitly opted in.
  const defaultSelectedKeys = runnableMissingJpItems
    .filter(
      (item) =>
        !item.hasAnyCachedTranscript &&
        (includeCommunityCovered || !item.hasCommunityTranscript),
    )
    .map((item) => item.line.key);

  return {
    svtId: params.lore.id,
    allItems,
    missingJpItems,
    runnableMissingJpItems,
    missingAudioItems,
    cachedSkippedItems,
    communitySkippedItems,
    defaultSelectedKeys,
  };
}

export interface VoiceBatchSnapshot {
  kind: 'servant_voice_batch';
  svtId: number;
  servantName: string;
  modelId: VoiceModelId;
  lineKeys: string[];
  useInitialPrompt: boolean;
  offlineOnly: boolean;
}

export interface VoiceBatchRunParams {
  servant: Pick<WikiServantDetail, 'id' | 'name' | 'nameJp' | 'noblePhantasms' | 'activeSkills'>;
  lore: WikiServantLore;
  modelId: VoiceModelId;
  selectedLineKeys: string[];
  useInitialPrompt: boolean;
  offlineOnly?: boolean;
  existingTranscripts?: Record<string, VoiceTranscriptRecord>;
  relatedNameResolver?: (svtId: number) => string | null;
  scope?: ProfileScope;
  existingTaskId?: string;
  onLineComplete?: (lineKey: string, result: VoiceTranscribeResult) => void;
  onLineError?: (lineKey: string, error: string) => void;
}

export interface VoiceBatchRunOutcome {
  taskId: string;
  status: LongTaskRecord['status'];
  completedKeys: string[];
  skippedCachedKeys: string[];
  failedKeys: Array<{ key: string; error: string }>;
  lowMemoryPaused: boolean;
}

export function findServantVoiceBatchTask(
  taskCenter: LongTaskCenter,
  svtId: number,
  scope: ProfileScope = VOICE_BATCH_DEFAULT_SCOPE,
): LongTaskRecord | null {
  const tasks = taskCenter.listAll(scope);
  for (const task of tasks) {
    const snap = task.inputSnapshot as Partial<VoiceBatchSnapshot> | undefined;
    if (snap?.kind === 'servant_voice_batch' && snap.svtId === svtId) {
      if (
        task.status === 'running' ||
        task.status === 'pausing' ||
        task.status === 'paused' ||
        task.status === 'queued' ||
        task.status === 'failed'
      ) {
        return task;
      }
    }
  }
  return null;
}

/**
 * Hydrates persisted batch jobs for VOICE_BATCH_DEFAULT_SCOPE, immediately emits the active
 * task for `svtId` (clearing any stale task from a previous servant), and subscribes to updates.
 */
export function bindServantVoiceBatchTask(params: {
  taskCenter: LongTaskCenter;
  svtId: number;
  onChange: (task: LongTaskRecord | null) => void;
  scope?: ProfileScope;
}): () => void {
  const scope = params.scope ?? VOICE_BATCH_DEFAULT_SCOPE;
  let disposed = false;
  const emitCurrent = () => {
    if (!disposed) {
      params.onChange(findServantVoiceBatchTask(params.taskCenter, params.svtId, scope));
    }
  };

  // Immediately refresh for the newly selected servant ID (never leave previous servant's task)
  emitCurrent();

  const unsub = params.taskCenter.subscribe(() => {
    emitCurrent();
  });

  // Hydrate persisted paused/interrupted batch jobs on restart and refresh again
  void params.taskCenter
    .hydrateFromPersistence(scope)
    .then(() => {
      emitCurrent();
    })
    .catch(() => {});

  return () => {
    disposed = true;
    unsub();
  };
}

function tvb(key: string, fallback: string, options?: Record<string, unknown>): string {
  if (!i18n.isInitialized) {
    if (!options) return fallback;
    return fallback.replace(/\{\{(\w+)\}\}/g, (_, k) => String(options[k] ?? ''));
  }
  return i18n.t(key, { ns: 'fgaa', defaultValue: fallback, ...options });
}

function localizedVoiceModelTitle(modelId: VoiceModelId): string {
  return tvb(`voiceAsr.models.${modelId}.title`, VOICE_MODEL_SPECS[modelId].titleEn);
}

function isLowMemoryError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  return msg.includes('low_memory') || msg.includes('low memory') || msg.includes('out of memory');
}

export class VoiceBatchRunner {
  private readonly taskCenter: LongTaskCenter;
  private readonly bridge: VoiceBridgeAdapter;
  private readonly workerId: string;
  private readonly activeControl = new Map<
    string,
    { pauseRequested: boolean; cancelRequested: boolean }
  >();

  constructor(options?: {
    taskCenter?: LongTaskCenter;
    bridge?: VoiceBridgeAdapter;
    workerId?: string;
  }) {
    this.taskCenter = options?.taskCenter ?? new LongTaskCenter();
    this.bridge = options?.bridge ?? getVoiceBridge();
    this.workerId = options?.workerId ?? `voice_batch_worker_${Date.now().toString(36)}`;
  }

  getTaskCenter(): LongTaskCenter {
    return this.taskCenter;
  }

  pauseTask(taskId: string): boolean {
    const ctrl = this.activeControl.get(taskId);
    if (ctrl) ctrl.pauseRequested = true;
    return this.taskCenter.requestPause(taskId);
  }

  cancelTask(
    taskId: string,
    reason = tvb('voiceAsr.batch.cancelledByUser', 'Voice batch completion cancelled by user'),
  ): boolean {
    const ctrl = this.activeControl.get(taskId);
    if (ctrl) ctrl.cancelRequested = true;
    return this.taskCenter.cancelTask(taskId, reason);
  }

  async runBatch(params: VoiceBatchRunParams): Promise<VoiceBatchRunOutcome> {
    const scope = params.scope ?? VOICE_BATCH_DEFAULT_SCOPE;
    const lineLookup = new Map<string, { line: WikiVoiceLine; groupType: string }>();
    for (const group of params.lore.voiceGroups) {
      for (const line of group.lines) {
        lineLookup.set(line.key, {
          line,
          groupType: line.groupType || group.groupType,
        });
      }
    }

    const dedupedKeys = [...new Set(params.selectedLineKeys)].filter((key) => {
      const item = lineLookup.get(key);
      if (!item) return false;
      return !resolveVoiceAudioPlan(item.line).isEmptyTrack;
    });

    if (dedupedKeys.length === 0) {
      throw new Error('VOICE_BATCH_EMPTY_SELECTION');
    }

    const modelLabel = localizedVoiceModelTitle(params.modelId);
    const snapshot: VoiceBatchSnapshot = {
      kind: 'servant_voice_batch',
      svtId: params.servant.id,
      servantName: params.servant.name,
      modelId: params.modelId,
      lineKeys: dedupedKeys,
      useInitialPrompt: params.useInitialPrompt,
      offlineOnly: Boolean(params.offlineOnly),
    };

    let task: LongTaskRecord | null = params.existingTaskId
      ? this.taskCenter.getTask(params.existingTaskId)
      : null;

    if (task) {
      // Resume existing persisted/paused task from checkpoint
      if (task.status === 'paused' || task.status === 'failed' || task.status === 'waiting_network') {
        this.taskCenter.resumeTask(task.taskId);
      }
    } else {
      const lineUnit = tvb('voiceAsr.batch.unit', 'lines');
      task = await this.taskCenter.submitJob({
        jobType: 'generic_job',
        title: tvb('voiceAsr.batch.jobTitle', `Voice Completion · ${params.servant.name}`, {
          servant: params.servant.name,
        }),
        scope,
        sessionScope: 'recovery',
        modelLabel,
        dataScopeSummary: tvb(
          'voiceAsr.batch.scopeSummary',
          `${params.servant.name} (${dedupedKeys.length} lines)`,
          { servant: params.servant.name, count: dedupedKeys.length },
        ),
        requiresGame: false,
        inputSnapshot: snapshot as unknown as Record<string, unknown>,
        total: dedupedKeys.length,
        unit: lineUnit,
      });
    }

    const taskId = task.taskId;
    const lockedModelId =
      ((task.inputSnapshot as Partial<VoiceBatchSnapshot> | undefined)?.modelId as VoiceModelId) ??
      params.modelId;
    const targetKeys =
      (task.inputSnapshot as Partial<VoiceBatchSnapshot> | undefined)?.lineKeys ?? dedupedKeys;

    const control = { pauseRequested: false, cancelRequested: false };
    this.activeControl.set(taskId, control);

    this.taskCenter.registerPauseHandler(taskId, () => {
      control.pauseRequested = true;
    });
    this.taskCenter.registerCancelHandler(taskId, () => {
      control.cancelRequested = true;
      void this.bridge.cancelTranscription(taskId).catch(() => {});
    });

    const lease = await this.taskCenter.claimLease({
      taskId,
      workerId: this.workerId,
      leaseTtlMs: 60_000,
    });
    if (!lease.ok) {
      this.activeControl.delete(taskId);
      const current = this.taskCenter.getTask(taskId);
      return {
        taskId,
        status: current?.status ?? 'paused',
        completedKeys: current?.checkpoint?.completedUnitIds ?? [],
        skippedCachedKeys: [],
        failedKeys: [],
        lowMemoryPaused: false,
      };
    }

    const generation = lease.generation;
    const completedSet = new Set<string>(lease.record.checkpoint?.completedUnitIds ?? []);
    const skippedCachedKeys: string[] = [];
    const failedKeys: Array<{ key: string; error: string }> = [];
    let lowMemoryPaused = false;

    try {
      for (let idx = 0; idx < targetKeys.length; idx += 1) {
        const key = targetKeys[idx];

        if (control.cancelRequested) {
          break;
        }
        if (control.pauseRequested) {
          this.taskCenter.confirmPaused(taskId);
          break;
        }

        if (completedSet.has(key)) {
          continue;
        }

        const entry = lineLookup.get(key);
        if (!entry) {
          completedSet.add(key);
          continue;
        }

        const existingRec = params.existingTranscripts?.[key];
        const hasReliableCache = Boolean(
          existingRec &&
            (existingRec.manualRevision?.text?.trim() ||
              Object.values(existingRec.resultsByModel).some(
                (r) => Boolean(r.text?.trim()) && !r.unreliable,
              )),
        );
        if (hasReliableCache) {
          skippedCachedKeys.push(key);
          completedSet.add(key);
          await this.taskCenter.commitUnitProgress({
            taskId,
            generation,
            stepId: VOICE_BATCH_STEP_ID,
            stageLabel: tvb('voiceAsr.batch.skippedCached', `Skipped cached: ${entry.line.name || key}`, {
              name: entry.line.name || key,
            }),
            unitId: key,
            dedupeKey: `${taskId}:${key}`,
            nextCursor: targetKeys[idx + 1] ?? null,
            completed: completedSet.size,
            total: targetKeys.length,
            unit: tvb('voiceAsr.batch.unit', 'lines'),
            summary: tvb(
              'voiceAsr.batch.summarySkippedCached',
              `Completed ${completedSet.size}/${targetKeys.length} (skipped cached)`,
              { done: completedSet.size, total: targetKeys.length },
            ),
          });
          continue;
        }

        this.taskCenter.heartbeat(taskId, generation, 60_000);
        const audioPlan = resolveVoiceAudioPlan(entry.line);
        const relatedNames = (entry.line.relatedSvtIds ?? [])
          .map((rid) => params.relatedNameResolver?.(rid) ?? null)
          .filter((v): v is string => Boolean(v));
        const promptInfo = buildLocalInitialPrompt({
          servant: params.servant,
          groupType: entry.groupType,
          relatedNames,
          enabled: params.useInitialPrompt,
        });

        try {
          const result = await this.bridge.transcribeLine({
            svtId: params.servant.id,
            voiceKey: key,
            voiceIds: entry.line.voiceIds,
            groupType: entry.groupType,
            audioAssets: audioPlan.segments.map((s) => s.url),
            delay: audioPlan.segments.map((s) => s.delaySecs),
            modelId: lockedModelId,
            useInitialPrompt: params.useInitialPrompt,
            initialPromptOverride: promptInfo.prompt,
            relatedSvtIds: entry.line.relatedSvtIds,
            forceRetranscribe: false,
            offlineOnly: Boolean(params.offlineOnly),
            taskId,
            isBatchItem: true,
          });

          if (control.cancelRequested) {
            break;
          }

          completedSet.add(key);
          params.onLineComplete?.(key, result);

          const isLast = completedSet.size >= targetKeys.length;
          const commitStatus = control.pauseRequested
            ? 'paused'
            : isLast
              ? 'completed'
              : 'running';

          await this.taskCenter.commitUnitProgress({
            taskId,
            generation,
            stepId: VOICE_BATCH_STEP_ID,
            stageLabel: isLast
              ? tvb('voiceAsr.batch.completedStage', `Batch completed (${completedSet.size}/${targetKeys.length})`, {
                  done: completedSet.size,
                  total: targetKeys.length,
                })
              : tvb('voiceAsr.batch.savedStage', `Saved: ${entry.line.name || key}`, {
                  name: entry.line.name || key,
                }),
            unitId: key,
            dedupeKey: `${taskId}:${key}`,
            nextCursor: targetKeys[idx + 1] ?? null,
            completed: completedSet.size,
            total: targetKeys.length,
            unit: tvb('voiceAsr.batch.unit', 'lines'),
            summary: tvb(
              'voiceAsr.batch.summaryModel',
              `Completed ${completedSet.size}/${targetKeys.length} (Model: ${localizedVoiceModelTitle(lockedModelId)})`,
              {
                done: completedSet.size,
                total: targetKeys.length,
                model: localizedVoiceModelTitle(lockedModelId),
              },
            ),
            status: commitStatus,
            statePatch: {
              lastCompletedKey: key,
              lastModelId: lockedModelId,
              failedCount: failedKeys.length,
            },
          });

          if (control.pauseRequested) {
            this.taskCenter.confirmPaused(taskId);
            break;
          }
        } catch (err) {
          if (control.cancelRequested) {
            break;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          if (isLowMemoryError(err)) {
            lowMemoryPaused = true;
            this.taskCenter.requestPause(taskId);
            this.taskCenter.confirmPaused(taskId);
            params.onLineError?.(key, errMsg);
            break;
          }
          failedKeys.push({ key, error: errMsg });
          params.onLineError?.(key, errMsg);
          completedSet.add(key);
          await this.taskCenter.commitUnitProgress({
            taskId,
            generation,
            stepId: VOICE_BATCH_STEP_ID,
            stageLabel: tvb('voiceAsr.batch.failedSkippedStage', `Failed & skipped: ${entry.line.name || key}`, {
              name: entry.line.name || key,
            }),
            unitId: key,
            dedupeKey: `${taskId}:${key}`,
            nextCursor: targetKeys[idx + 1] ?? null,
            completed: completedSet.size,
            total: targetKeys.length,
            unit: tvb('voiceAsr.batch.unit', 'lines'),
            summary: tvb(
              'voiceAsr.batch.summaryWithFailed',
              `Completed ${completedSet.size}/${targetKeys.length} (${failedKeys.length} failed)`,
              { done: completedSet.size, total: targetKeys.length, failed: failedKeys.length },
            ),
            status: completedSet.size >= targetKeys.length ? 'completed' : 'running',
            statePatch: {
              lastErrorKey: key,
              lastError: errMsg,
              failedCount: failedKeys.length,
            },
          });
        }
      }

      const finalTask = this.taskCenter.getTask(taskId);
      if (
        finalTask &&
        finalTask.status === 'running' &&
        !control.pauseRequested &&
        !control.cancelRequested &&
        completedSet.size >= targetKeys.length
      ) {
        await this.taskCenter.commitUnitProgress({
          taskId,
          generation,
          stepId: VOICE_BATCH_STEP_ID,
          stageLabel: tvb('voiceAsr.batch.completedStage', `Batch completed (${completedSet.size}/${targetKeys.length})`, {
            done: completedSet.size,
            total: targetKeys.length,
          }),
          completed: completedSet.size,
          total: targetKeys.length,
          unit: tvb('voiceAsr.batch.unit', 'lines'),
          summary: tvb(
            'voiceAsr.batch.summaryWithFailed',
            `Completed ${completedSet.size}/${targetKeys.length} (${failedKeys.length} failed)`,
            { done: completedSet.size, total: targetKeys.length, failed: failedKeys.length },
          ),
          status: 'completed',
        });
      }
    } finally {
      this.activeControl.delete(taskId);
    }

    const latest = this.taskCenter.getTask(taskId);
    return {
      taskId,
      status: latest?.status ?? 'completed',
      completedKeys: [...completedSet],
      skippedCachedKeys,
      failedKeys,
      lowMemoryPaused,
    };
  }
}

let cachedSharedRunner: VoiceBatchRunner | null = null;
let cachedSharedTaskCenter: LongTaskCenter | null = null;

export function getSharedVoiceBatchRunner(taskCenter: LongTaskCenter): VoiceBatchRunner {
  if (cachedSharedRunner && cachedSharedTaskCenter === taskCenter) {
    return cachedSharedRunner;
  }
  cachedSharedTaskCenter = taskCenter;
  cachedSharedRunner = new VoiceBatchRunner({ taskCenter });
  return cachedSharedRunner;
}
