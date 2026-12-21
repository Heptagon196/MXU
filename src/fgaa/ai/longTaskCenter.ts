import type { AiPersistenceAdapter, JobCommitOutcome } from './aiPersistence';
import { tai } from './aiLocaleText';
import type {
  AiSessionScope,
  LongTaskCheckpoint,
  LongTaskJobType,
  LongTaskRecord,
  LongTaskStatus,
  ProfileScope,
  ProgressEvent,
  SkillStageState,
} from './types';

export type TaskCenterListener = (tasks: LongTaskRecord[]) => void;

const TERMINAL_STATUSES = new Set<LongTaskStatus>(['completed', 'failed', 'cancelled']);
const NEEDS_ATTENTION_STATUSES = new Set<LongTaskStatus>([
  'awaiting_confirmation',
  'waiting_network',
  'failed',
]);
const IN_PROGRESS_STATUSES = new Set<LongTaskStatus>(['queued', 'running', 'pausing', 'paused']);

export interface SubmitJobParams {
  taskId?: string;
  jobType: LongTaskJobType;
  title: string;
  scope: ProfileScope;
  sessionScope: AiSessionScope;
  modelLabel: string;
  dataScopeSummary: string;
  sourceSessionId?: string;
  dedupeBatchKey?: string;
  requiresGame?: boolean;
  targetDeviceLabel?: string;
  pendingGameAction?: string;
  inputSnapshot?: Record<string, unknown>;
  inputVersion?: number;
  executorVersion?: number;
  dependencies?: Array<{ refId: string; version: number }>;
  total?: number;
  unit?: string;
  onCancel?: () => void;
  onPause?: () => void;
}

export interface GroupedTasks {
  needsAttention: LongTaskRecord[];
  inProgress: LongTaskRecord[];
  finished: LongTaskRecord[];
}

/**
 * Unified progress event store and persistent long-task center.
 *
 * Guarantees:
 * - Only real resumable background jobs enter the center (ordinary Q&A stays in chat via runId).
 * - Deduplicates by (taskId, stepId, attempt, seq) and `dedupeBatchKey`.
 * - Persists atomically before execution and enforces `generation` monotonicity so stale workers
 *   can never overwrite newer progress.
 * - Graceful pause (`running` -> `pausing` -> `paused`) with persisted `manuallyPaused` flag
 *   so restart/reconnect never auto-resumes user-paused or terminal jobs.
 */
export class LongTaskCenter {
  private readonly tasks = new Map<string, LongTaskRecord>();
  private readonly seenEventKeys = new Set<string>();
  private readonly highestSeqByTaskStep = new Map<string, number>();
  private readonly listeners = new Set<TaskCenterListener>();
  private readonly cancelHandlers = new Map<string, () => void>();
  private readonly pauseHandlers = new Map<string, () => void>();
  private persistence: AiPersistenceAdapter | null = null;
  private persistChain: Promise<void> | null = null;
  private seq = 0;

  constructor(options?: { persistence?: AiPersistenceAdapter | null }) {
    this.persistence = options?.persistence ?? null;
  }

  attachPersistence(adapter: AiPersistenceAdapter | null): void {
    this.persistence = adapter;
  }

  subscribe(listener: TaskCenterListener): () => void {
    this.listeners.add(listener);
    listener(this.listAll());
    return () => {
      this.listeners.delete(listener);
    };
  }

  registerCancelHandler(taskId: string, handler: () => void): void {
    this.cancelHandlers.set(taskId, handler);
  }

  registerPauseHandler(taskId: string, handler: () => void): void {
    this.pauseHandlers.set(taskId, handler);
  }

  /**
   * Synchronous creation helper retained for tests & direct callers.
   * For crash-safe persist-before-execute submission, prefer `submitJob()`.
   */
  createTask(params: {
    taskId?: string;
    jobType?: LongTaskJobType;
    title: string;
    scope: ProfileScope;
    sessionScope: AiSessionScope;
    modelLabel: string;
    dataScopeSummary: string;
    sourceSessionId?: string;
    dedupeBatchKey?: string;
    requiresGame?: boolean;
    targetDeviceLabel?: string;
    pendingGameAction?: string;
    inputSnapshot?: Record<string, unknown>;
    inputVersion?: number;
    executorVersion?: number;
    dependencies?: Array<{ refId: string; version: number }>;
    total?: number;
    unit?: string;
    onCancel?: () => void;
    onPause?: () => void;
  }): LongTaskRecord {
    // Trigger-batch deduplication: reuse existing active/pending job for the same batch key
    if (params.dedupeBatchKey) {
      for (const existing of this.tasks.values()) {
        if (
          existing.profileId === params.scope.profileId &&
          existing.region === params.scope.region &&
          existing.dedupeBatchKey === params.dedupeBatchKey &&
          existing.status !== 'cancelled'
        ) {
          return structuredClone(existing);
        }
      }
    }

    const taskId = params.taskId ?? `aitask_${++this.seq}_${Date.now()}`;
    const now = new Date().toISOString();
    const record: LongTaskRecord = {
      taskId,
      jobType: params.jobType ?? 'generic_job',
      title: params.title,
      profileId: params.scope.profileId,
      region: params.scope.region,
      scope: params.sessionScope,
      status: 'queued',
      currentStep: tai('ai.rt.task.queued', '排队中'),
      requiresGame: params.requiresGame ?? false,
      targetDeviceLabel: params.targetDeviceLabel,
      pendingGameAction: params.pendingGameAction,
      sourceSessionId: params.sourceSessionId,
      dedupeBatchKey: params.dedupeBatchKey,
      inputSnapshot: params.inputSnapshot ? structuredClone(params.inputSnapshot) : undefined,
      inputVersion: params.inputVersion ?? 1,
      executorVersion: params.executorVersion ?? 1,
      dependencies: params.dependencies ? [...params.dependencies] : [],
      generation: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      retryCount: 0,
      nextRetryAt: null,
      lastEventSeq: 0,
      manuallyPaused: false,
      modelLabel: params.modelLabel,
      activeSkills: [],
      dataScopeSummary: params.dataScopeSummary,
      startedAt: now,
      updatedAt: now,
      lastSavedAt: now,
      elapsedMs: 0,
      completed: params.total !== undefined ? 0 : undefined,
      total: params.total,
      unit: params.unit,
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
    if (params.onCancel) this.cancelHandlers.set(taskId, params.onCancel);
    if (params.onPause) this.pauseHandlers.set(taskId, params.onPause);
    this.persistAsync(record);
    this.emit();
    return structuredClone(record);
  }

  /**
   * Persist-first job submission: writes atomically to host storage BEFORE returning the jobId.
   */
  async submitJob(params: SubmitJobParams): Promise<LongTaskRecord> {
    if (params.dedupeBatchKey) {
      for (const existing of this.tasks.values()) {
        if (
          existing.profileId === params.scope.profileId &&
          existing.region === params.scope.region &&
          existing.dedupeBatchKey === params.dedupeBatchKey &&
          existing.status !== 'cancelled'
        ) {
          return structuredClone(existing);
        }
      }
    }
    const created = this.createTask(params);
    if (this.persistence) {
      await this.persistence.commitJob(params.scope, created);
    }
    return created;
  }

  /**
   * Atomically claim an execution lease and bump `generation`.
   * Rejects if another active non-expired lease holds this job, or if job is paused/terminal.
   */
  async claimLease(params: {
    taskId: string;
    workerId: string;
    leaseTtlMs?: number;
    nowMs?: number;
  }): Promise<{ ok: true; generation: number; record: LongTaskRecord } | { ok: false; reason: string }> {
    const task = this.tasks.get(params.taskId);
    if (!task) return { ok: false, reason: 'TASK_NOT_FOUND' };
    if (TERMINAL_STATUSES.has(task.status)) return { ok: false, reason: `TASK_TERMINAL:${task.status}` };
    if (task.manuallyPaused || task.status === 'paused' || task.status === 'pausing') {
      return { ok: false, reason: 'TASK_PAUSED' };
    }
    if (task.status === 'awaiting_confirmation') {
      return { ok: false, reason: 'TASK_AWAITING_CONFIRMATION' };
    }

    const nowMs = params.nowMs ?? Date.now();
    const existingLeaseExp = task.leaseExpiresAt ? Date.parse(task.leaseExpiresAt) : 0;
    if (
      task.leaseOwner &&
      task.leaseOwner !== params.workerId &&
      Number.isFinite(existingLeaseExp) &&
      existingLeaseExp > nowMs
    ) {
      return { ok: false, reason: `LEASE_HELD_BY:${task.leaseOwner}` };
    }

    const prevGen = task.generation ?? 0;
    const nextGen = prevGen + 1;
    const ttl = params.leaseTtlMs ?? 30_000;
    const nowIso = new Date(nowMs).toISOString();

    const candidate: LongTaskRecord = structuredClone(task);
    candidate.generation = nextGen;
    candidate.leaseOwner = params.workerId;
    candidate.leaseExpiresAt = new Date(nowMs + ttl).toISOString();
    candidate.lastHeartbeatAt = nowIso;
    candidate.status = 'running';
    candidate.waitingReason = undefined;
    candidate.progressCard.status = 'running';
    candidate.updatedAt = nowIso;
    candidate.lastSavedAt = nowIso;

    if (this.persistence) {
      const outcome = await this.persistence.commitJob(
        { profileId: candidate.profileId, region: candidate.region },
        candidate,
        prevGen,
      );
      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason ?? 'LEASE_COMMIT_CONFLICT' };
      }
    }

    this.tasks.set(params.taskId, candidate);
    this.emit();
    return { ok: true, generation: nextGen, record: structuredClone(candidate) };
  }

  heartbeat(taskId: string, generation: number, leaseTtlMs = 30_000, nowMs = Date.now()): boolean {
    const task = this.tasks.get(taskId);
    if (!task || (task.generation ?? 0) !== generation || TERMINAL_STATUSES.has(task.status)) {
      return false;
    }
    task.lastHeartbeatAt = new Date(nowMs).toISOString();
    task.leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();
    return true;
  }

  /**
   * Generation-guarded atomic progress commit for a completed unit/batch.
   * Rejects late writes from obsolete generations so stale executors never overwrite new progress.
   */
  async commitUnitProgress(params: {
    taskId: string;
    generation: number;
    stepId: string;
    stageLabel: string;
    unitId?: string;
    dedupeKey?: string;
    nextCursor?: string | null;
    completed?: number;
    total?: number;
    unit?: string;
    summary?: string;
    artifactRefs?: string[];
    statePatch?: Record<string, unknown>;
    inputVersions?: Record<string, number>;
    requiresGameNext?: boolean;
    pendingGameAction?: string;
    status?: LongTaskStatus;
    nowIso?: string;
  }): Promise<JobCommitOutcome> {
    const task = this.tasks.get(params.taskId);
    if (!task) return { ok: false, generation: 0, reason: 'TASK_NOT_FOUND' };
    const currentGen = task.generation ?? 0;
    if (params.generation !== currentGen) {
      return {
        ok: false,
        generation: currentGen,
        reason: `STALE_GENERATION: worker ${params.generation} != current ${currentGen}`,
      };
    }
    if (task.status === 'cancelled' || task.status === 'completed') {
      return { ok: false, generation: currentGen, reason: `TASK_TERMINAL:${task.status}` };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const candidate = structuredClone(task);

    const prevCheckpoint = candidate.checkpoint;
    const completedUnitIds = new Set<string>(prevCheckpoint?.completedUnitIds ?? []);
    const dedupeKeys = new Set<string>(prevCheckpoint?.dedupeKeys ?? []);

    if (params.dedupeKey && dedupeKeys.has(params.dedupeKey)) {
      return { ok: true, generation: currentGen, reason: 'ALREADY_COMMITTED_DEDUPE' };
    }
    if (params.unitId) completedUnitIds.add(params.unitId);
    if (params.dedupeKey) dedupeKeys.add(params.dedupeKey);

    const nextSeq = (candidate.lastEventSeq ?? 0) + 1;
    candidate.lastEventSeq = nextSeq;
    candidate.updatedAt = nowIso;
    candidate.lastSavedAt = nowIso;
    candidate.currentStep = params.stageLabel;
    if (params.completed !== undefined) candidate.completed = params.completed;
    else if (params.unitId) candidate.completed = completedUnitIds.size;
    if (params.total !== undefined) candidate.total = params.total;
    if (params.unit !== undefined) candidate.unit = params.unit;
    if (params.requiresGameNext !== undefined) candidate.requiresGame = params.requiresGameNext;
    if (params.pendingGameAction !== undefined) candidate.pendingGameAction = params.pendingGameAction;
    if (params.artifactRefs) {
      for (const ref of params.artifactRefs) {
        if (!candidate.candidateRefs.includes(ref)) candidate.candidateRefs.push(ref);
      }
    }

    const nextStatus =
      candidate.status === 'pausing' && params.status !== 'completed'
        ? 'paused'
        : (params.status ?? 'running');
    candidate.status = nextStatus;
    if (nextStatus === 'paused') {
      candidate.manuallyPaused = true;
      candidate.leaseOwner = null;
      candidate.leaseExpiresAt = null;
    } else if (TERMINAL_STATUSES.has(nextStatus)) {
      candidate.leaseOwner = null;
      candidate.leaseExpiresAt = null;
      if (params.summary && !candidate.stageOutcomes.includes(params.summary)) {
        candidate.stageOutcomes.push(params.summary);
      }
    }

    candidate.progressCard.status = nextStatus;
    candidate.progressCard.updatedAt = nowIso;
    let stage = candidate.progressCard.stages.find((s) => s.stepId === params.stepId);
    if (!stage) {
      stage = {
        stepId: params.stepId,
        skillId: candidate.jobType ?? 'general',
        title: params.stageLabel,
        status: nextStatus,
        summary: params.summary ?? '',
        artifactRefs: [],
        updatedAt: nowIso,
      };
      candidate.progressCard.stages.push(stage);
    }
    stage.title = params.stageLabel;
    stage.status = nextStatus;
    if (params.summary !== undefined) stage.summary = params.summary;
    if (candidate.completed !== undefined) stage.completed = candidate.completed;
    if (candidate.total !== undefined) stage.total = candidate.total;
    if (candidate.unit !== undefined) stage.unit = candidate.unit;
    if (params.artifactRefs) {
      for (const ref of params.artifactRefs) {
        if (!stage.artifactRefs.includes(ref)) stage.artifactRefs.push(ref);
      }
    }
    stage.updatedAt = nowIso;
    candidate.progressCard.activeStepId = TERMINAL_STATUSES.has(nextStatus) ? null : params.stepId;
    if (nextStatus === 'completed' && params.summary) {
      candidate.progressCard.finalSummary = params.summary;
    }

    candidate.checkpoint = {
      taskId: candidate.taskId,
      profileId: candidate.profileId,
      region: candidate.region,
      scope: candidate.scope,
      inputVersions: {
        ...(prevCheckpoint?.inputVersions ?? {}),
        ...(params.inputVersions ?? {}),
      },
      executorVersion: candidate.executorVersion ?? 1,
      lastStepId: params.stepId,
      lastSeq: nextSeq,
      savedAt: nowIso,
      authorizationExpiresAt: prevCheckpoint?.authorizationExpiresAt,
      cursor: params.nextCursor !== undefined ? params.nextCursor : (prevCheckpoint?.cursor ?? null),
      completedUnitIds: [...completedUnitIds],
      dedupeKeys: [...dedupeKeys],
      stateSnapshot: {
        ...(prevCheckpoint?.stateSnapshot ?? {}),
        ...(params.statePatch ?? {}),
      },
    };

    if (this.persistence) {
      const outcome = await this.persistence.commitJob(
        { profileId: candidate.profileId, region: candidate.region },
        candidate,
        currentGen,
      );
      if (!outcome.ok) return outcome;
    }

    this.tasks.set(params.taskId, candidate);
    this.emit();
    return { ok: true, generation: currentGen };
  }

  emitProgress(event: ProgressEvent): boolean {
    const task = this.tasks.get(event.taskId);
    if (!task) return false;
    if (TERMINAL_STATUSES.has(task.status) && !TERMINAL_STATUSES.has(event.status)) {
      return false;
    }
    // Never let a plain progress event silently wake a manually paused job
    if (task.manuallyPaused && event.status === 'running') {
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
    task.lastSavedAt = event.timestamp;
    task.lastEventSeq = Math.max(task.lastEventSeq ?? 0, event.seq);
    task.elapsedMs = Math.max(0, nowMs - startMs);
    task.status = task.status === 'pausing' && event.status === 'running' ? 'pausing' : event.status;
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
    card.status = task.status;
    card.updatedAt = event.timestamp;
    let stage = card.stages.find((s) => s.stepId === event.stepId);
    if (!stage) {
      stage = {
        stepId: event.stepId,
        skillId: event.skillId ?? 'general',
        title: event.stageLabel,
        status: task.status,
        summary: event.summary ?? '',
        artifactRefs: [],
        updatedAt: event.timestamp,
      };
      card.stages.push(stage);
    }
    stage.title = event.stageLabel;
    stage.status = task.status;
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

    card.activeStepId = TERMINAL_STATUSES.has(task.status) ? null : event.stepId;
    if (task.status === 'completed' && event.summary) {
      card.finalSummary = event.summary;
      if (!task.stageOutcomes.includes(event.summary)) {
        task.stageOutcomes.push(event.summary);
      }
    }
    if (task.status === 'failed' && event.summary) {
      card.errorMessage = event.summary;
      task.failureReason = event.summary;
    }

    this.persistAsync(task);
    this.emit();
    return true;
  }

  /**
   * Graceful pause: if a worker is running with a pause handler, enter `pausing` first and
   * transition to `paused` once the worker saves its checkpoint; otherwise pause immediately.
   */
  requestPause(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status) || task.status === 'paused') return false;
    const nowIso = new Date().toISOString();
    task.manuallyPaused = true;
    task.updatedAt = nowIso;
    task.lastSavedAt = nowIso;

    const handler = this.pauseHandlers.get(taskId);
    if (task.status === 'running' && handler) {
      task.status = 'pausing';
      task.waitingReason = tai('ai.rt.task.pausingCheckpoint', '正在保存当前检查点后暂停');
      task.progressCard.status = 'pausing';
      this.persistAsync(task);
      this.emit();
      handler();
      return true;
    }

    task.status = 'paused';
    task.waitingReason = tai('ai.rt.task.manualPaused', '用户手动暂停');
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.progressCard.status = 'paused';
    this.persistAsync(task);
    this.emit();
    return true;
  }

  confirmPaused(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return false;
    const nowIso = new Date().toISOString();
    task.status = 'paused';
    task.manuallyPaused = true;
    task.waitingReason = tai('ai.rt.task.pausedWithCheckpoint', '已保存检查点并暂停');
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.progressCard.status = 'paused';
    task.updatedAt = nowIso;
    task.lastSavedAt = nowIso;
    this.persistAsync(task);
    this.emit();
    return true;
  }

  pauseTask(taskId: string): boolean {
    return this.requestPause(taskId);
  }

  resumeTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (
      !task ||
      (task.status !== 'paused' &&
        task.status !== 'awaiting_confirmation' &&
        task.status !== 'waiting_network' &&
        task.status !== 'failed')
    ) {
      return false;
    }
    const nowIso = new Date().toISOString();
    task.manuallyPaused = false;
    task.waitingReason = undefined;
    task.nextRetryAt = null;
    task.status = 'queued';
    task.progressCard.status = 'queued';
    task.updatedAt = nowIso;
    task.lastSavedAt = nowIso;
    this.persistAsync(task);
    this.emit();
    return true;
  }

  markWaitingNetwork(
    taskId: string,
    reason: string,
    retryAfterMs?: number,
    nowMs = Date.now(),
  ): boolean {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return false;
    const retries = (task.retryCount ?? 0) + 1;
    task.retryCount = retries;
    // Jittered exponential backoff (capped at 5 min) unless service gives Retry-After
    const baseDelay = retryAfterMs ?? Math.min(300_000, 1_500 * Math.pow(2, Math.min(retries, 7)));
    const jitter = retryAfterMs ? 0 : Math.floor(baseDelay * 0.15 * Math.random());
    const nextIso = new Date(nowMs + baseDelay + jitter).toISOString();
    const nowIso = new Date(nowMs).toISOString();

    task.status = retries >= 5 ? 'failed' : 'waiting_network';
    task.waitingReason =
      retries >= 5
        ? tai('ai.rt.task.networkFailedLimit', '连续 {{retries}} 次网络/服务失败：{{reason}}（已转为可处理状态）', {
            retries,
            reason,
          })
        : tai('ai.rt.task.waitingNetwork', '等待网络/服务恢复：{{reason}}', { reason });
    task.failureReason = retries >= 5 ? reason : undefined;
    task.nextRetryAt = retries >= 5 ? null : nextIso;
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.progressCard.status = task.status;
    task.updatedAt = nowIso;
    task.lastSavedAt = nowIso;
    this.persistAsync(task);
    this.emit();
    return true;
  }

  markAwaitingConfirmation(
    taskId: string,
    params: {
      waitingReason: string;
      nextStepHint?: string;
      targetDeviceLabel?: string;
      pendingGameAction?: string;
    },
  ): boolean {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return false;
    const nowIso = new Date().toISOString();
    task.status = 'awaiting_confirmation';
    task.waitingReason = params.waitingReason;
    task.nextStepHint = params.nextStepHint;
    if (params.targetDeviceLabel) task.targetDeviceLabel = params.targetDeviceLabel;
    if (params.pendingGameAction) task.pendingGameAction = params.pendingGameAction;
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.progressCard.status = 'awaiting_confirmation';
    task.updatedAt = nowIso;
    task.lastSavedAt = nowIso;
    this.persistAsync(task);
    this.emit();
    return true;
  }

  /**
   * Cancel persists terminal state and revokes execution eligibility FIRST,
   * then invokes the active cancel handler to abort in-flight work.
   */
  cancelTask(taskId: string, reason = tai('ai.rt.task.userCancelled', '用户已取消任务')): boolean {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) return false;
    const nowIso = new Date().toISOString();
    task.status = 'cancelled';
    task.manuallyPaused = false;
    task.waitingReason = undefined;
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.generation = (task.generation ?? 0) + 1;
    task.progressCard.status = 'cancelled';
    task.progressCard.activeStepId = null;
    task.progressCard.finalSummary = reason;
    task.updatedAt = nowIso;
    task.lastSavedAt = nowIso;
    this.persistAsync(task);
    const handler = this.cancelHandlers.get(taskId);
    this.cancelHandlers.delete(taskId);
    this.pauseHandlers.delete(taskId);
    handler?.();
    this.emit();
    return true;
  }

  deleteTask(taskId: string): boolean {
    const existing = this.tasks.get(taskId);
    if (!existing) return false;
    if (!TERMINAL_STATUSES.has(existing.status)) {
      this.cancelTask(taskId, tai('ai.rt.task.removed', '任务已移除'));
    }
    const deleted = this.tasks.delete(taskId);
    if (deleted) {
      this.persistFullScopeAsync({ profileId: existing.profileId, region: existing.region });
      this.emit();
    }
    return deleted;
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
    const nowIso = new Date().toISOString();
    const checkpoint: LongTaskCheckpoint = {
      taskId,
      profileId: task.profileId,
      region: task.region,
      scope: task.scope,
      inputVersions: { ...inputVersions },
      executorVersion: task.executorVersion ?? 1,
      lastStepId: lastStage?.stepId ?? null,
      lastSeq: this.seenEventKeys.size,
      savedAt: nowIso,
      authorizationExpiresAt,
      cursor: task.checkpoint?.cursor ?? null,
      completedUnitIds: task.checkpoint?.completedUnitIds ? [...task.checkpoint.completedUnitIds] : [],
      dedupeKeys: task.checkpoint?.dedupeKeys ? [...task.checkpoint.dedupeKeys] : [],
      stateSnapshot: structuredClone(stateSnapshot),
    };
    task.checkpoint = checkpoint;
    task.lastSavedAt = nowIso;
    this.persistAsync(task);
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
    currentExecutorVersion?: number;
    nowIso?: string;
  }): { ok: boolean; reason?: string } {
    const { checkpoint, currentScope, currentInputVersions } = params;
    if (
      checkpoint.profileId !== currentScope.profileId ||
      checkpoint.region !== currentScope.region
    ) {
      return { ok: false, reason: 'CHECKPOINT_PROFILE_MISMATCH' };
    }
    if (
      params.currentExecutorVersion !== undefined &&
      checkpoint.executorVersion !== undefined &&
      checkpoint.executorVersion !== params.currentExecutorVersion
    ) {
      return {
        ok: false,
        reason: `CHECKPOINT_EXECUTOR_VERSION_CHANGED:${checkpoint.executorVersion}->${params.currentExecutorVersion}`,
      };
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

  /**
   * Hydrate persisted jobs for a given profile/region from host transactional storage.
   * Recovers expired leases on restart without automatically waking manually paused/terminal jobs.
   */
  async hydrateFromPersistence(scope: ProfileScope, nowMs = Date.now()): Promise<number> {
    if (!this.persistence) return 0;
    const raw = await this.persistence.loadNamespace(scope, 'jobs');
    if (!raw) return 0;
    let count = 0;
    try {
      const env = JSON.parse(raw) as { version?: number; jobs?: Record<string, LongTaskRecord> };
      if (env?.version !== 1 || !env.jobs) return 0;
      for (const job of Object.values(env.jobs)) {
        if (job.profileId !== scope.profileId || job.region !== scope.region) continue;
        const cloned = structuredClone(job);
        // Reclaim stale leases from crashed processes
        const leaseExp = cloned.leaseExpiresAt ? Date.parse(cloned.leaseExpiresAt) : 0;
        if (cloned.leaseOwner && (!Number.isFinite(leaseExp) || leaseExp <= nowMs)) {
          cloned.leaseOwner = null;
          cloned.leaseExpiresAt = null;
        }
        // If crashed during `pausing`, honor the user's pause intent
        if (cloned.status === 'pausing') {
          cloned.status = 'paused';
          cloned.manuallyPaused = true;
          cloned.progressCard.status = 'paused';
        }
        const existing = this.tasks.get(cloned.taskId);
        if (!existing || (cloned.generation ?? 0) >= (existing.generation ?? 0)) {
          this.tasks.set(cloned.taskId, cloned);
          count += 1;
        }
      }
      if (count > 0) this.emit();
    } catch {
      // Corrupt file ignored safely
    }
    return count;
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

  get(taskId: string): LongTaskRecord | null {
    return this.getTask(taskId);
  }

  getTask(taskId: string): LongTaskRecord | null {
    const task = this.tasks.get(taskId);
    return task ? structuredClone(task) : null;
  }

  listBySession(sessionId: string): LongTaskRecord[] {
    return [...this.tasks.values()]
      .filter((t) => t.sourceSessionId === sessionId)
      .map((t) => structuredClone(t));
  }

  listAll(scope?: ProfileScope): LongTaskRecord[] {
    const list = [...this.tasks.values()].filter(
      (t) => !scope || (t.profileId === scope.profileId && t.region === scope.region),
    );
    return list
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((t) => structuredClone(t));
  }

  groupForCenter(scope?: ProfileScope): GroupedTasks {
    const all = this.listAll(scope);
    const needsAttention: LongTaskRecord[] = [];
    const inProgress: LongTaskRecord[] = [];
    const finished: LongTaskRecord[] = [];
    for (const task of all) {
      if (NEEDS_ATTENTION_STATUSES.has(task.status)) needsAttention.push(task);
      else if (IN_PROGRESS_STATUSES.has(task.status)) inProgress.push(task);
      else finished.push(task);
    }
    return { needsAttention, inProgress, finished };
  }

  /** Badge count strictly counts tasks requiring player attention for the active profile/region. */
  countNeedsAttention(scope: ProfileScope): number {
    return this.groupForCenter(scope).needsAttention.length;
  }

  async flushPersistence(): Promise<void> {
    if (this.persistChain) {
      await this.persistChain;
    }
  }

  private enqueuePersistence(op: () => Promise<unknown>): void {
    const run = () =>
      op().then(
        () => undefined,
        () => undefined,
      );
    const next = this.persistChain ? this.persistChain.then(run, run) : run();
    const tracked = next.finally(() => {
      if (this.persistChain === tracked) {
        this.persistChain = null;
      }
    });
    this.persistChain = tracked;
  }

  private persistAsync(record: LongTaskRecord): void {
    if (!this.persistence) return;
    const persistence = this.persistence;
    const copy = structuredClone(record);
    this.enqueuePersistence(() =>
      persistence.commitJob({ profileId: copy.profileId, region: copy.region }, copy),
    );
  }

  private persistFullScopeAsync(scope: ProfileScope): void {
    if (!this.persistence) return;
    const persistence = this.persistence;
    const jobs: Record<string, LongTaskRecord> = {};
    for (const task of this.tasks.values()) {
      if (task.profileId === scope.profileId && task.region === scope.region) {
        jobs[task.taskId] = structuredClone(task);
      }
    }
    const payload = JSON.stringify({ version: 1, jobs });
    this.enqueuePersistence(() => persistence.saveNamespace(scope, 'jobs', payload));
  }

  private emit(): void {
    const snapshot = this.listAll();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
