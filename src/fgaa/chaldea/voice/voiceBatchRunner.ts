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
}

export interface VoiceBatchPlan {
  svtId: number;
  allItems: PlannedVoiceLineItem[];
  missingJpItems: PlannedVoiceLineItem[];
  runnableMissingJpItems: PlannedVoiceLineItem[];
  missingAudioItems: PlannedVoiceLineItem[];
  cachedSkippedItems: PlannedVoiceLineItem[];
  /** Default selection: missing upstream JP + has audio + not already cached (switching models does not trigger bulk recompute). */
  defaultSelectedKeys: string[];
}

export function planVoiceBatch(params: {
  lore: WikiServantLore;
  existingTranscripts?: Record<string, VoiceTranscriptRecord>;
  activeModelId?: VoiceModelId | null;
}): VoiceBatchPlan {
  const existing = params.existingTranscripts ?? {};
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

      allItems.push({
        line,
        groupType: line.groupType || group.groupType,
        groupLabel: group.label,
        hasUpstreamJp: display.hasUpstreamJp,
        hasAudio: !plan.isEmptyTrack,
        hasAnyCachedTranscript,
        hasActiveModelTranscript,
      });
    }
  }

  const missingJpItems = allItems.filter((item) => !item.hasUpstreamJp);
  const runnableMissingJpItems = missingJpItems.filter((item) => item.hasAudio);
  const missingAudioItems = missingJpItems.filter((item) => !item.hasAudio);
  const cachedSkippedItems = runnableMissingJpItems.filter((item) => item.hasAnyCachedTranscript);
  // Switching models does NOT trigger bulk recomputation of already cached lines.
  const defaultSelectedKeys = runnableMissingJpItems
    .filter((item) => !item.hasAnyCachedTranscript)
    .map((item) => item.line.key);

  return {
    svtId: params.lore.id,
    allItems,
    missingJpItems,
    runnableMissingJpItems,
    missingAudioItems,
    cachedSkippedItems,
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

  cancelTask(taskId: string, reason = '用户已取消语音批量补全'): boolean {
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

    const modelSpec = VOICE_MODEL_SPECS[params.modelId];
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
      task = await this.taskCenter.submitJob({
        jobType: 'generic_job',
        title: `语音补全 · ${params.servant.name}`,
        scope,
        sessionScope: 'recovery',
        modelLabel: modelSpec.titleZh,
        dataScopeSummary: `${params.servant.name}（${dedupedKeys.length} 条语音）`,
        requiresGame: false,
        inputSnapshot: snapshot as unknown as Record<string, unknown>,
        total: dedupedKeys.length,
        unit: '条',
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
            stageLabel: `跳过已缓存：${entry.line.name || key}`,
            unitId: key,
            dedupeKey: `${taskId}:${key}`,
            nextCursor: targetKeys[idx + 1] ?? null,
            completed: completedSet.size,
            total: targetKeys.length,
            unit: '条',
            summary: `已完成 ${completedSet.size}/${targetKeys.length} 条（跳过已缓存）`,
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
              ? `批量补全完成（${completedSet.size}/${targetKeys.length}）`
              : `已保存：${entry.line.name || key}`,
            unitId: key,
            dedupeKey: `${taskId}:${key}`,
            nextCursor: targetKeys[idx + 1] ?? null,
            completed: completedSet.size,
            total: targetKeys.length,
            unit: '条',
            summary: `已完成 ${completedSet.size}/${targetKeys.length} 条（模型：${VOICE_MODEL_SPECS[lockedModelId].titleZh}）`,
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
            stageLabel: `条目失败已跳过：${entry.line.name || key}`,
            unitId: key,
            dedupeKey: `${taskId}:${key}`,
            nextCursor: targetKeys[idx + 1] ?? null,
            completed: completedSet.size,
            total: targetKeys.length,
            unit: '条',
            summary: `已完成 ${completedSet.size}/${targetKeys.length}（失败 ${failedKeys.length} 条）`,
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
          stageLabel: `批量补全完成（${completedSet.size}/${targetKeys.length}）`,
          completed: completedSet.size,
          total: targetKeys.length,
          unit: '条',
          summary: `已完成 ${completedSet.size}/${targetKeys.length} 条（失败 ${failedKeys.length} 条）`,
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
