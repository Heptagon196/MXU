import type { LongTaskCenter } from './longTaskCenter';
import type { LongTaskJobType, LongTaskRecord, ProfileScope } from './types';
import { tai } from './aiLocaleText';

export type RecoveryTrigger = 'startup' | 'network_online' | 'foreground' | 'manual_resume';

export interface JobExecutionContext {
  job: LongTaskRecord;
  generation: number;
  signal: AbortSignal;
  isPauseRequested: () => boolean;
  isOnline: () => boolean;
  heartbeat: () => boolean;
  commitUnit: (params: {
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
    status?: LongTaskRecord['status'];
  }) => Promise<{ ok: boolean; reason?: string }>;
  markWaitingNetwork: (reason: string, retryAfterMs?: number) => void;
  markAwaitingConfirmation: (params: {
    waitingReason: string;
    nextStepHint?: string;
    targetDeviceLabel?: string;
    pendingGameAction?: string;
  }) => void;
}

export type JobExecutorFn = (ctx: JobExecutionContext) => Promise<void>;

export interface RecoverAllOptions {
  scope: ProfileScope;
  trigger: RecoveryTrigger;
  online: boolean;
  currentInputVersions?: Record<string, number>;
  currentExecutorVersion?: number;
  nowMs?: number;
}

export interface RecoveryReport {
  trigger: RecoveryTrigger;
  hydratedCount: number;
  resumedJobIds: string[];
  awaitingConfirmationJobIds: string[];
  skippedPausedJobIds: string[];
  skippedTerminalJobIds: string[];
  skippedAlreadyRunningJobIds: string[];
  waitingNetworkJobIds: string[];
}

/**
 * Host-level resumable job scheduler.
 *
 * Guarantees:
 * - Single unified `recoverAll` flow for startup, network reconnect, and foreground return.
 * - Atomic lease claim + monotonic `generation` + in-process single-flight guard prevent
 *   double execution even when startup and network-online fire simultaneously.
 * - Manually paused, cancelled, and terminal jobs are never auto-resumed across restarts.
 * - Jobs whose next step requires starting/reconnecting/operating the game transition to
 *   `awaiting_confirmation` instead of silently launching the game.
 */
export class ResumableJobScheduler {
  private readonly center: LongTaskCenter;
  private readonly workerId: string;
  private readonly executors = new Map<LongTaskJobType, JobExecutorFn>();
  private readonly activeRuns = new Map<string, Promise<void>>();
  private readonly pauseFlags = new Map<string, boolean>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly idempotentOps = new Set<string>();
  private onlineState = true;
  private recoverInFlight: Promise<RecoveryReport> | null = null;

  constructor(center: LongTaskCenter, workerId = `worker_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`) {
    this.center = center;
    this.workerId = workerId;
  }

  setOnline(online: boolean): void {
    this.onlineState = online;
  }

  isOnline(): boolean {
    return this.onlineState;
  }

  registerExecutor(jobType: LongTaskJobType, executor: JobExecutorFn): void {
    this.executors.set(jobType, executor);
  }

  /**
   * Idempotent side-effect guard using stable operationId.
   * Returns true if this operation has NOT run yet (and marks it committed after `fn` succeeds).
   */
  async runIdempotentOperation<T>(
    operationId: string,
    fn: () => Promise<T> | T,
  ): Promise<{ executed: boolean; value?: T }> {
    if (this.idempotentOps.has(operationId)) {
      return { executed: false };
    }
    const value = await fn();
    this.idempotentOps.add(operationId);
    return { executed: true, value };
  }

  /**
   * Dispatch a single resumable job if it has a registered executor and is eligible to run.
   */
  async dispatchJob(taskId: string, nowMs = Date.now()): Promise<boolean> {
    if (this.activeRuns.has(taskId)) {
      return false;
    }
    const task = this.center.getTask(taskId);
    if (!task) return false;
    const jobType = task.jobType ?? 'generic_job';
    const executor = this.executors.get(jobType);
    if (!executor) return false;

    const claimed = await this.center.claimLease({
      taskId,
      workerId: this.workerId,
      nowMs,
    });
    if (!claimed.ok) return false;

    const generation = claimed.generation;
    const controller = new AbortController();
    this.pauseFlags.set(taskId, false);
    this.abortControllers.set(taskId, controller);

    this.center.registerCancelHandler(taskId, () => {
      controller.abort();
    });
    this.center.registerPauseHandler(taskId, () => {
      this.pauseFlags.set(taskId, true);
    });

    const runPromise = (async () => {
      const ctx: JobExecutionContext = {
        job: claimed.record,
        generation,
        signal: controller.signal,
        isPauseRequested: () => Boolean(this.pauseFlags.get(taskId)),
        isOnline: () => this.onlineState,
        heartbeat: () => this.center.heartbeat(taskId, generation),
        commitUnit: (patch) =>
          this.center.commitUnitProgress({
            taskId,
            generation,
            ...patch,
          }),
        markWaitingNetwork: (reason, retryAfterMs) => {
          this.center.markWaitingNetwork(taskId, reason, retryAfterMs);
        },
        markAwaitingConfirmation: (params) => {
          this.center.markAwaitingConfirmation(taskId, params);
        },
      };

      try {
        await executor(ctx);
        const latest = this.center.getTask(taskId);
        if (latest && latest.status === 'pausing') {
          this.center.confirmPaused(taskId);
        }
      } catch (err) {
        const latest = this.center.getTask(taskId);
        if (controller.signal.aborted || latest?.status === 'cancelled') {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (/NETWORK|OFFLINE|FETCH|ECONN|TIMEOUT|503|429/i.test(msg)) {
          this.center.markWaitingNetwork(taskId, msg);
        } else {
          this.center.emitProgress({
            taskId,
            stepId: latest?.checkpoint?.lastStepId ?? 'execute',
            attempt: (latest?.retryCount ?? 0) + 1,
            seq: (latest?.lastEventSeq ?? 0) + 1,
            timestamp: new Date().toISOString(),
            stageLabel: latest?.currentStep || tai('ai.rt.sched.execFailed', '执行失败'),
            status: 'failed',
            summary: msg,
          });
        }
      } finally {
        this.activeRuns.delete(taskId);
        this.abortControllers.delete(taskId);
        this.pauseFlags.delete(taskId);
      }
    })();

    this.activeRuns.set(taskId, runPromise);
    return true;
  }

  /**
   * Wait for all currently active job promises to settle (useful for deterministic tests and graceful shutdown).
   */
  async waitForIdle(): Promise<void> {
    while (this.activeRuns.size > 0) {
      await Promise.allSettled([...this.activeRuns.values()]);
    }
  }

  /**
   * Explicit user confirmation to resume a job that is `awaiting_confirmation` (e.g., game scan after restart)
   * or manually `paused`.
   */
  async confirmAndResumeJob(taskId: string, nowMs = Date.now()): Promise<boolean> {
    const task = this.center.getTask(taskId);
    if (!task) return false;
    if (!this.center.resumeTask(taskId)) return false;
    return this.dispatchJob(taskId, nowMs);
  }

  /**
   * Unified recovery routine invoked on startup, network reconnect, or foreground return.
   * Serializes concurrent calls (e.g., startup + network_online firing together) so no job is double-started.
   */
  async recoverAll(options: RecoverAllOptions): Promise<RecoveryReport> {
    if (this.recoverInFlight) {
      await this.recoverInFlight;
    }
    const run = this.performRecovery(options);
    this.recoverInFlight = run;
    try {
      return await run;
    } finally {
      if (this.recoverInFlight === run) {
        this.recoverInFlight = null;
      }
    }
  }

  private async performRecovery(options: RecoverAllOptions): Promise<RecoveryReport> {
    this.onlineState = options.online;
    const nowMs = options.nowMs ?? Date.now();
    const hydratedCount = await this.center.hydrateFromPersistence(options.scope, nowMs);
    const jobs = this.center.listAll(options.scope);

    const report: RecoveryReport = {
      trigger: options.trigger,
      hydratedCount,
      resumedJobIds: [],
      awaitingConfirmationJobIds: [],
      skippedPausedJobIds: [],
      skippedTerminalJobIds: [],
      skippedAlreadyRunningJobIds: [],
      waitingNetworkJobIds: [],
    };

    for (const job of jobs) {
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') {
        report.skippedTerminalJobIds.push(job.taskId);
        continue;
      }
      if (job.manuallyPaused || job.status === 'paused' || job.status === 'pausing') {
        report.skippedPausedJobIds.push(job.taskId);
        continue;
      }
      if (this.activeRuns.has(job.taskId)) {
        report.skippedAlreadyRunningJobIds.push(job.taskId);
        continue;
      }

      // Verify checkpoint integrity (profile, region, input versions, executor version, auth expiry)
      if (job.checkpoint) {
        const check = this.center.verifyCheckpointForRecovery({
          checkpoint: job.checkpoint,
          currentScope: options.scope,
          currentInputVersions: options.currentInputVersions ?? job.checkpoint.inputVersions,
          currentExecutorVersion: options.currentExecutorVersion ?? job.executorVersion ?? 1,
          nowIso: new Date(nowMs).toISOString(),
        });
        if (!check.ok) {
          this.center.markAwaitingConfirmation(job.taskId, {
            waitingReason: tai(
              'ai.rt.sched.verifyFailed',
              '恢复核验未通过（{{reason}}），已冻结受影响步骤并保留已有成果',
              { reason: check.reason },
            ),
            nextStepHint: tai('ai.rt.sched.verifyFailedHint', '请核对档案、重新授权或确认重算范围'),
          });
          report.awaitingConfirmationJobIds.push(job.taskId);
          continue;
        }
      }

      // If next step requires starting, reconnecting, or operating the game -> NEVER auto-launch!
      if (job.requiresGame) {
        const unitSuffix = job.unit ? ` ${job.unit}` : '';
        const completedText =
          job.completed !== undefined && job.total !== undefined
            ? tai('ai.rt.sched.completedOfTotal', '已完成 {{completed}}/{{total}}{{unitSuffix}}', {
                completed: job.completed,
                total: job.total,
                unitSuffix,
              })
            : job.completed !== undefined
              ? tai('ai.rt.sched.completedCount', '已完成 {{completed}}{{unitSuffix}}', {
                  completed: job.completed,
                  unitSuffix,
                })
              : tai('ai.rt.sched.checkpointSaved', '已保存当前检查点');
        this.center.markAwaitingConfirmation(job.taskId, {
          waitingReason: tai(
            'ai.rt.sched.needsGameConfirm',
            '下一步需要操作游戏（{{completedText}}），等待玩家确认后继续',
            { completedText },
          ),
          nextStepHint: tai('ai.rt.sched.needsGameHint', '选择继续扫描、改用已扫数据、稍后或取消'),
          targetDeviceLabel: job.targetDeviceLabel,
          pendingGameAction: job.pendingGameAction ?? tai('ai.rt.sched.continueGameRead', '继续游戏读取'),
        });
        report.awaitingConfirmationJobIds.push(job.taskId);
        continue;
      }

      if (job.status === 'awaiting_confirmation') {
        report.awaitingConfirmationJobIds.push(job.taskId);
        continue;
      }

      if (job.status === 'waiting_network') {
        if (!options.online) {
          report.waitingNetworkJobIds.push(job.taskId);
          continue;
        }
        const retryAtMs = job.nextRetryAt ? Date.parse(job.nextRetryAt) : 0;
        if (options.trigger !== 'network_online' && Number.isFinite(retryAtMs) && retryAtMs > nowMs) {
          report.waitingNetworkJobIds.push(job.taskId);
          continue;
        }
      }

      // Re-queue crashed `running` or ready `waiting_network` / `queued` jobs
      if (job.status === 'waiting_network') {
        this.center.resumeTask(job.taskId);
      }

      const started = await this.dispatchJob(job.taskId, nowMs);
      if (started) {
        report.resumedJobIds.push(job.taskId);
      }
    }

    return report;
  }
}
