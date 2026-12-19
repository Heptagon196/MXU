import type {
  AiSessionScope,
  LongTaskCheckpoint,
  LongTaskRecord,
  LongTaskStatus,
  ProfileScope,
  ProgressEvent,
  SkillStageState,
} from './types';

export type TaskCenterListener = (tasks: LongTaskRecord[]) => void;

const TERMINAL_STATUSES = new Set<LongTaskStatus>(['completed', 'failed', 'cancelled']);

/**
 * Unified progress event store and long-task center.
 * Deduplicates by (taskId, stepId, attempt, seq), keeps state across chat view changes,
 * and supports checkpoint serialization + verified recovery.
 */
export class LongTaskCenter {
  private readonly tasks = new Map<string, LongTaskRecord>();
  private readonly seenEventKeys = new Set<string>();
  private readonly highestSeqByTaskStep = new Map<string, number>();
  private readonly listeners = new Set<TaskCenterListener>();
  private readonly cancelHandlers = new Map<string, () => void>();
  private seq = 0;

  subscribe(listener: TaskCenterListener): () => void {
    this.listeners.add(listener);
    listener(this.listAll());
    return () => {
      this.listeners.delete(listener);
    };
  }

  createTask(params: {
    taskId?: string;
    title: string;
    scope: ProfileScope;
    sessionScope: AiSessionScope;
    modelLabel: string;
    dataScopeSummary: string;
    onCancel?: () => void;
  }): LongTaskRecord {
    const taskId = params.taskId ?? `aitask_${++this.seq}_${Date.now()}`;
    const now = new Date().toISOString();
    const record: LongTaskRecord = {
      taskId,
      title: params.title,
      profileId: params.scope.profileId,
      region: params.scope.region,
      scope: params.sessionScope,
      status: 'queued',
      currentStep: '排队中',
      modelLabel: params.modelLabel,
      activeSkills: [],
      dataScopeSummary: params.dataScopeSummary,
      startedAt: now,
      updatedAt: now,
      elapsedMs: 0,
      stageOutcomes: [],
      candidateRefs: [],
      progressCard: {
        taskId,
        title: params.title,
        status: 'queued',
        activeStepId: null,
        stages: [],
        expanded: false,
        updatedAt: now,
      },
    };
    this.tasks.set(taskId, record);
    if (params.onCancel) {
      this.cancelHandlers.set(taskId, params.onCancel);
    }
    this.emit();
    return structuredClone(record);
  }

  emitProgress(event: ProgressEvent): boolean {
    const task = this.tasks.get(event.taskId);
    if (!task) return false;
    // Never let stale events overwrite an already terminal task.
    if (TERMINAL_STATUSES.has(task.status) && !TERMINAL_STATUSES.has(event.status)) {
      return false;
    }

    const dedupeKey = `${event.taskId}:${event.stepId}:${event.attempt}:${event.seq}`;
    if (this.seenEventKeys.has(dedupeKey)) {
      return false;
    }
    const stepKey = `${event.taskId}:${event.stepId}:${event.attempt}`;
    const highest = this.highestSeqByTaskStep.get(stepKey) ?? -1;
    if (event.seq < highest) {
      return false;
    }

    this.seenEventKeys.add(dedupeKey);
    this.highestSeqByTaskStep.set(stepKey, event.seq);

    const nowMs = Date.parse(event.timestamp) || Date.now();
    const startMs = Date.parse(task.startedAt) || nowMs;
    task.updatedAt = event.timestamp;
    task.elapsedMs = Math.max(0, nowMs - startMs);
    task.status = event.status;
    task.currentStep = event.stageLabel;
    if (event.completed !== undefined) task.completed = event.completed;
    if (event.total !== undefined) task.total = event.total;
    if (event.unit !== undefined) task.unit = event.unit;
    if (event.skillId && !task.activeSkills.includes(event.skillId)) {
      task.activeSkills.push(event.skillId);
    }
    if (event.artifactRefs) {
      for (const ref of event.artifactRefs) {
        if (!task.candidateRefs.includes(ref)) {
          task.candidateRefs.push(ref);
        }
      }
    }

    const card = task.progressCard;
    card.status = event.status;
    card.updatedAt = event.timestamp;
    let stage = card.stages.find((s) => s.stepId === event.stepId);
    if (!stage) {
      stage = {
        stepId: event.stepId,
        skillId: event.skillId ?? 'general',
        title: event.stageLabel,
        status: event.status,
        summary: event.summary ?? '',
        artifactRefs: [],
        updatedAt: event.timestamp,
      };
      card.stages.push(stage);
    }
    stage.title = event.stageLabel;
    stage.status = event.status;
    if (event.summary !== undefined) stage.summary = event.summary;
    if (event.unit !== undefined) stage.unit = event.unit;
    if (event.completed !== undefined) stage.completed = event.completed;
    if (event.total !== undefined) stage.total = event.total;
    if (event.estimatedPosition !== undefined) stage.estimatedPosition = event.estimatedPosition;
    if (event.visualPayload !== undefined) stage.visualPayload = structuredClone(event.visualPayload);
    if (event.artifactRefs) {
      for (const ref of event.artifactRefs) {
        if (!stage.artifactRefs.includes(ref)) stage.artifactRefs.push(ref);
      }
    }
    stage.updatedAt = event.timestamp;

    card.activeStepId = TERMINAL_STATUSES.has(event.status) ? null : event.stepId;
    if (event.status === 'completed' && event.summary) {
      card.finalSummary = event.summary;
      if (!task.stageOutcomes.includes(event.summary)) {
        task.stageOutcomes.push(event.summary);
      }
    }
    if (event.status === 'failed' && event.summary) {
      card.errorMessage = event.summary;
    }

    this.emit();
    return true;
  }

  pauseTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return false;
    task.status = 'paused';
    task.progressCard.status = 'paused';
    task.updatedAt = new Date().toISOString();
    this.emit();
    return true;
  }

  resumeTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'paused') return false;
    task.status = 'running';
    task.progressCard.status = 'running';
    task.updatedAt = new Date().toISOString();
    this.emit();
    return true;
  }

  cancelTask(taskId: string, reason = '用户已取消任务'): boolean {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return false;
    task.status = 'cancelled';
    task.progressCard.status = 'cancelled';
    task.progressCard.activeStepId = null;
    task.progressCard.finalSummary = reason;
    task.updatedAt = new Date().toISOString();
    const handler = this.cancelHandlers.get(taskId);
    this.cancelHandlers.delete(taskId);
    handler?.();
    this.emit();
    return true;
  }

  saveCheckpoint(
    taskId: string,
    inputVersions: Record<string, number>,
    stateSnapshot: Record<string, unknown>,
    authorizationExpiresAt?: string,
  ): LongTaskCheckpoint {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`TASK_NOT_FOUND: ${taskId}`);
    const lastStage: SkillStageState | undefined =
      task.progressCard.stages[task.progressCard.stages.length - 1];
    const checkpoint: LongTaskCheckpoint = {
      taskId,
      profileId: task.profileId,
      region: task.region,
      scope: task.scope,
      inputVersions: { ...inputVersions },
      lastStepId: lastStage?.stepId ?? null,
      lastSeq: this.seenEventKeys.size,
      savedAt: new Date().toISOString(),
      authorizationExpiresAt,
      stateSnapshot: structuredClone(stateSnapshot),
    };
    task.checkpoint = checkpoint;
    this.emit();
    return structuredClone(checkpoint);
  }

  /**
   * Restore a checkpoint only after verifying profile/region, non-expired authorization,
   * and matching input versions to avoid duplicate writes or stale actions.
   */
  verifyCheckpointForRecovery(params: {
    checkpoint: LongTaskCheckpoint;
    currentScope: ProfileScope;
    currentInputVersions: Record<string, number>;
    nowIso?: string;
  }): { ok: boolean; reason?: string } {
    const { checkpoint, currentScope, currentInputVersions } = params;
    if (
      checkpoint.profileId !== currentScope.profileId ||
      checkpoint.region !== currentScope.region
    ) {
      return { ok: false, reason: 'CHECKPOINT_PROFILE_MISMATCH' };
    }
    if (checkpoint.authorizationExpiresAt) {
      const now = Date.parse(params.nowIso ?? new Date().toISOString());
      const exp = Date.parse(checkpoint.authorizationExpiresAt);
      if (Number.isFinite(exp) && now > exp) {
        return { ok: false, reason: 'CHECKPOINT_AUTHORIZATION_EXPIRED' };
      }
    }
    for (const [key, expectedVersion] of Object.entries(checkpoint.inputVersions)) {
      if (currentInputVersions[key] !== expectedVersion) {
        return {
          ok: false,
          reason: `CHECKPOINT_INPUT_VERSION_CHANGED:${key}`,
        };
      }
    }
    return { ok: true };
  }

  exportSnapshot(): string {
    return JSON.stringify({
      version: 1,
      tasks: this.listAll(),
    });
  }

  hydrateSnapshot(json: string): number {
    const parsed = JSON.parse(json) as { version?: number; tasks?: LongTaskRecord[] };
    if (parsed.version !== 1 || !Array.isArray(parsed.tasks)) {
      throw new Error('Invalid LongTaskCenter snapshot');
    }
    let count = 0;
    for (const task of parsed.tasks) {
      if (!this.tasks.has(task.taskId)) {
        this.tasks.set(task.taskId, structuredClone(task));
        count += 1;
      }
    }
    this.emit();
    return count;
  }

  getTask(taskId: string): LongTaskRecord | null {
    const task = this.tasks.get(taskId);
    return task ? structuredClone(task) : null;
  }

  listAll(scope?: ProfileScope): LongTaskRecord[] {
    const list = [...this.tasks.values()].filter(
      (t) => !scope || (t.profileId === scope.profileId && t.region === scope.region),
    );
    return list
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((t) => structuredClone(t));
  }

  private emit(): void {
    const snapshot = this.listAll();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
