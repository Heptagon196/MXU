import type {
  AccountSnapshotStore,
  InventoryItemRecord,
  ServantInstanceRecord,
} from './accountSnapshot';
import type { HostInteractionManager } from './interactionTools';
import type { LongTaskCenter } from './longTaskCenter';
import type { JobExecutionContext, ResumableJobScheduler } from './taskScheduler';
import type { LongTaskRecord, ProfileScope } from './types';
import { tai } from './aiLocaleText';

export interface ScanPageFrameResult {
  pageId: string;
  pageLabel: string;
  /** Detected screen hazard that must immediately halt read-only scanning. */
  hazard?: 'login_screen' | 'verification_prompt' | 'account_mismatch' | 'spending_dialog' | null;
  filterLabel?: string;
  sortLabel?: string;
  /** Stable overlap row keys (never screen coordinates or scroll percentages). */
  visibleRowIds: string[];
  servants?: ServantInstanceRecord[];
  inventoryItems?: InventoryItemRecord[];
  lowConfidenceItems?: Array<{ field: string; label: string; observedValue: unknown; confidence: number }>;
  conflicts?: Array<{ field: string; label: string; previousValue: unknown; observedValue: unknown }>;
  nextCursor: string | null;
}

export interface ControlledScanWorkflowDriver {
  /** Launch or attach to the target game instance (NEVER called before explicit grant confirmation). */
  ensureConnected: (params: {
    deviceId: string;
    scope: ProfileScope;
    grantId: string;
  }) => Promise<{ connected: boolean; reason?: string }>;
  /** Read the next page/window using MaaFramework stable row alignment (no fixed coordinates). */
  scanStep: (params: {
    pageId: string;
    cursor: string | null;
    previousOverlapRowIds: string[];
    expectedFilter?: string;
    expectedSort?: string;
    signal: AbortSignal;
  }) => Promise<ScanPageFrameResult>;
  releaseSessionResources: (deviceId: string) => Promise<void> | void;
}

export interface ScanReviewDraft {
  jobId: string;
  profileId: string;
  region: ProfileScope['region'];
  scannedAt: string;
  coveredPages: string[];
  servants: ServantInstanceRecord[];
  inventoryItems: InventoryItemRecord[];
  lowConfidenceItems: NonNullable<ScanPageFrameResult['lowConfidenceItems']>;
  conflicts: NonNullable<ScanPageFrameResult['conflicts']>;
  status: 'pending_review' | 'accepted' | 'discarded';
}

export interface SubmitScanJobParams {
  grantId: string;
  scope: ProfileScope;
  deviceId: string;
  deviceLabel: string;
  pages: string[];
  title?: string;
  sourceSessionId?: string;
  /** Optional local post-scan step (e.g. simulate 120 teams after scan finishes). */
  followUpLocalUnits?: string[];
  dataDestination?: 'local_only' | 'allow_summary_to_model';
}

/**
 * Controlled MaaFramework account scan lifecycle integrated with `LongTaskCenter`,
 * `ResumableJobScheduler`, `HostInteractionManager`, and `AccountSnapshotStore`.
 *
 * Invariants:
 * - Strictly requires a valid single-use host `PermissionGrantToken`.
 * - Tracks stable overlap row IDs + filter/sort; if overlap cannot align, re-traverses & deduplicates.
 * - Immediately pauses to `awaiting_confirmation` on login/verification/account-mismatch/spending screens.
 * - On restart while `requiresGame === true`, NEVER launches or clicks the game before re-confirmation.
 * - If scan finished and only local computation remains (`requiresGame === false`), resumes automatically.
 * - Writes into `AccountSnapshotStore` only after player reviews/confirms (unknown is never coerced to 0).
 */
export class ControlledScanCoordinator {
  private readonly center: LongTaskCenter;
  private readonly scheduler: ResumableJobScheduler;
  private readonly interactions: HostInteractionManager;
  private readonly snapshotStore: AccountSnapshotStore;
  private readonly driver: ControlledScanWorkflowDriver;
  private readonly pendingReviews = new Map<string, ScanReviewDraft>();
  private readonly localFollowUpExecutor?: (unitId: string, job: LongTaskRecord) => Promise<void>;

  constructor(deps: {
    center: LongTaskCenter;
    scheduler: ResumableJobScheduler;
    interactions: HostInteractionManager;
    snapshotStore: AccountSnapshotStore;
    driver: ControlledScanWorkflowDriver;
    localFollowUpExecutor?: (unitId: string, job: LongTaskRecord) => Promise<void>;
  }) {
    this.center = deps.center;
    this.scheduler = deps.scheduler;
    this.interactions = deps.interactions;
    this.snapshotStore = deps.snapshotStore;
    this.driver = deps.driver;
    this.localFollowUpExecutor = deps.localFollowUpExecutor;

    this.scheduler.registerExecutor('account_scan', (ctx) => this.executeScanJob(ctx));
  }

  async submitApprovedScanJob(params: SubmitScanJobParams): Promise<{
    ok: true;
    job: LongTaskRecord;
  } | {
    ok: false;
    reason: string;
  }> {
    const consumed = this.interactions.consumeGrant({
      grantId: params.grantId,
      expectedAction: 'scan_account',
      expectedScope: params.scope,
      expectedDeviceId: params.deviceId,
    });
    if (!consumed.ok) {
      return { ok: false, reason: consumed.reason };
    }

    const totalUnits = params.pages.length + (params.followUpLocalUnits?.length ?? 0);
    const job = await this.center.submitJob({
      jobType: 'account_scan',
      title:
        params.title ??
        tai('ai.rt.scan.defaultTitle', '补扫账号资料（{{pages}}）', {
          pages: params.pages.join(' / '),
        }),
      scope: params.scope,
      sessionScope: 'chat',
      modelLabel: tai('ai.rt.scan.modelLabel', 'MaaFramework 受控扫描'),
      dataScopeSummary: `${params.scope.region} · ${params.deviceLabel} · ${
        params.dataDestination === 'allow_summary_to_model'
          ? tai('ai.rt.scan.destAllowModel', '允许摘要给模型')
          : tai('ai.rt.scan.destLocalOnly', '仅本地计算')
      }`,
      sourceSessionId: params.sourceSessionId,
      requiresGame: true,
      targetDeviceLabel: params.deviceLabel,
      pendingGameAction: tai('ai.rt.scan.pendingAction', '受控只读扫描：{{pages}}', {
        pages: params.pages.join('、'),
      }),
      total: totalUnits,
      unit: tai('ai.rt.scan.unitStep', '步'),
      inputSnapshot: {
        deviceId: params.deviceId,
        deviceLabel: params.deviceLabel,
        grantId: consumed.grant.grantId,
        pages: [...params.pages],
        followUpLocalUnits: [...(params.followUpLocalUnits ?? [])],
        dataDestination: params.dataDestination ?? consumed.grant.dataDestination,
      },
    });

    await this.scheduler.dispatchJob(job.taskId);
    return { ok: true, job: this.center.getTask(job.taskId) ?? job };
  }

  private async executeScanJob(ctx: JobExecutionContext): Promise<void> {
    const snap = (ctx.job.inputSnapshot ?? {}) as {
      deviceId?: string;
      grantId?: string;
      pages?: string[];
      followUpLocalUnits?: string[];
    };
    const deviceId = snap.deviceId ?? 'default_device';
    const grantId = snap.grantId ?? 'resumed_confirmed';
    const pages = Array.isArray(snap.pages) ? snap.pages : [];
    const followUps = Array.isArray(snap.followUpLocalUnits) ? snap.followUpLocalUnits : [];
    const totalUnits = pages.length + followUps.length;

    const prevState = (ctx.job.checkpoint?.stateSnapshot ?? {}) as {
      coveredPages?: string[];
      lastOverlapRowIds?: string[];
      lastFilter?: string;
      lastSort?: string;
      servants?: ServantInstanceRecord[];
      inventoryItems?: InventoryItemRecord[];
      lowConfidenceItems?: NonNullable<ScanPageFrameResult['lowConfidenceItems']>;
      conflicts?: NonNullable<ScanPageFrameResult['conflicts']>;
      scanPhaseComplete?: boolean;
    };

    const completedSet = new Set<string>(ctx.job.checkpoint?.completedUnitIds ?? []);
    const coveredPages = new Set<string>(prevState.coveredPages ?? []);
    const collectedServants: ServantInstanceRecord[] = [...(prevState.servants ?? [])];
    const collectedItems: InventoryItemRecord[] = [...(prevState.inventoryItems ?? [])];
    const lowConf = [...(prevState.lowConfidenceItems ?? [])];
    const conflicts = [...(prevState.conflicts ?? [])];
    let overlapRowIds = [...(prevState.lastOverlapRowIds ?? [])];
    let expectedFilter = prevState.lastFilter;
    let expectedSort = prevState.lastSort;
    let scanPhaseComplete = Boolean(prevState.scanPhaseComplete);

    const remainingPages = pages.filter((p) => !completedSet.has(`scan:${p}`));

    // Phase A: Game scanning (only if pages remain)
    if (!scanPhaseComplete && remainingPages.length > 0) {
      const conn = await this.driver.ensureConnected({
        deviceId,
        scope: { profileId: ctx.job.profileId, region: ctx.job.region },
        grantId,
      });
      if (!conn.connected) {
        ctx.markAwaitingConfirmation({
          waitingReason:
            conn.reason ?? tai('ai.rt.scan.notConnected', '游戏实例未连接，请连接后确认继续扫描'),
          nextStepHint: tai('ai.rt.scan.connectHint', '连接游戏后点继续，或改为导入/手填'),
          targetDeviceLabel: ctx.job.targetDeviceLabel,
          pendingGameAction: tai('ai.rt.scan.continueScanPage', '继续扫描 {{page}}', {
            page: remainingPages[0],
          }),
        });
        return;
      }

      try {
        for (const pageId of remainingPages) {
          if (ctx.signal.aborted) return;
          if (ctx.isPauseRequested()) {
            this.center.confirmPaused(ctx.job.taskId);
            return;
          }

          let cursor: string | null = ctx.job.checkpoint?.cursor ?? null;
          let pageDone = false;
          let guardLoops = 0;

          while (!pageDone && guardLoops < 50) {
            guardLoops += 1;
            if (ctx.signal.aborted) return;
            if (ctx.isPauseRequested()) {
              this.center.confirmPaused(ctx.job.taskId);
              return;
            }
            ctx.heartbeat();

            const frame = await this.driver.scanStep({
              pageId,
              cursor,
              previousOverlapRowIds: overlapRowIds,
              expectedFilter,
              expectedSort,
              signal: ctx.signal,
            });

            if (frame.hazard) {
              const hazardText: Record<string, string> = {
                login_screen: tai('ai.rt.scan.hazardLogin', '检测到登录界面，已立即暂停只读扫描'),
                verification_prompt: tai('ai.rt.scan.hazardVerify', '检测到验证弹窗，已立即暂停只读扫描'),
                account_mismatch: tai(
                  'ai.rt.scan.hazardMismatch',
                  '检测到账号与绑定档案不符，已阻止继续扫描并保留原结果',
                ),
                spending_dialog: tai(
                  'ai.rt.scan.hazardSpending',
                  '检测到消费/消耗确认界面，已立即中止只读操作',
                ),
              };
              ctx.markAwaitingConfirmation({
                waitingReason:
                  hazardText[frame.hazard] ??
                  tai('ai.rt.scan.hazardGeneric', '检测到异常界面({{hazard}})，已暂停', {
                    hazard: frame.hazard,
                  }),
                nextStepHint: tai('ai.rt.scan.hazardHint', '请手动处理游戏界面后再决定继续或取消'),
                targetDeviceLabel: ctx.job.targetDeviceLabel,
                pendingGameAction: tai('ai.rt.scan.reviewAndContinue', '复核并继续扫描 {{page}}', {
                  page: frame.pageLabel,
                }),
              });
              return;
            }

            // Re-traverse detection: if filter/sort changed or zero overlap on non-first page, deduplicate by ID
            const filterChanged =
              (expectedFilter && frame.filterLabel && expectedFilter !== frame.filterLabel) ||
              (expectedSort && frame.sortLabel && expectedSort !== frame.sortLabel);
            if (filterChanged) {
              expectedFilter = frame.filterLabel;
              expectedSort = frame.sortLabel;
            } else {
              expectedFilter = expectedFilter ?? frame.filterLabel;
              expectedSort = expectedSort ?? frame.sortLabel;
            }

            // Deduplicate servants by instanceId and inventory by itemId
            for (const svt of frame.servants ?? []) {
              const idx = collectedServants.findIndex((s) => s.instanceId === svt.instanceId);
              if (idx >= 0) collectedServants[idx] = svt;
              else collectedServants.push(svt);
            }
            for (const item of frame.inventoryItems ?? []) {
              const idx = collectedItems.findIndex((i) => i.itemId === item.itemId);
              if (idx >= 0) collectedItems[idx] = item;
              else collectedItems.push(item);
            }
            for (const lc of frame.lowConfidenceItems ?? []) lowConf.push(lc);
            for (const cf of frame.conflicts ?? []) conflicts.push(cf);

            overlapRowIds = [...frame.visibleRowIds];
            cursor = frame.nextCursor;
            pageDone = cursor === null;

            const isLastPageAndNoFollowUps =
              pageDone &&
              coveredPages.size + 1 >= pages.length &&
              followUps.length === 0;
            const moreScanPagesRemain = !pageDone || coveredPages.size + 1 < pages.length;

            if (pageDone) {
              coveredPages.add(pageId);
              completedSet.add(`scan:${pageId}`);
            }

            const commit = await ctx.commitUnit({
              stepId: `scan_${pageId}`,
              stageLabel: tai('ai.rt.scan.stageScanPage', '扫描 {{page}}', { page: frame.pageLabel }),
              unitId: pageDone ? `scan:${pageId}` : undefined,
              dedupeKey: `scan:${pageId}:${cursor ?? 'end'}`,
              nextCursor: pageDone ? null : cursor,
              completed: completedSet.size,
              total: totalUnits,
              unit: tai('ai.rt.scan.unitStep', '步'),
              summary: pageDone
                ? tai(
                    'ai.rt.scan.pageDoneSummary',
                    '已完成 {{page}}（累计从者 {{servants}}，素材 {{items}}）',
                    {
                      page: frame.pageLabel,
                      servants: collectedServants.length,
                      items: collectedItems.length,
                    },
                  )
                : tai('ai.rt.scan.pageScanningSummary', '正在扫描 {{page}}', { page: frame.pageLabel }),
              requiresGameNext: moreScanPagesRemain,
              pendingGameAction: moreScanPagesRemain
                ? tai('ai.rt.scan.continueScanPage', '继续扫描 {{page}}', { page: pageId })
                : undefined,
              status: isLastPageAndNoFollowUps ? 'completed' : 'running',
              statePatch: {
                coveredPages: [...coveredPages],
                lastOverlapRowIds: overlapRowIds,
                lastFilter: expectedFilter,
                lastSort: expectedSort,
                servants: collectedServants,
                inventoryItems: collectedItems,
                lowConfidenceItems: lowConf,
                conflicts,
                scanPhaseComplete: !moreScanPagesRemain,
              },
            });
            if (!commit.ok) return;
          }
        }
      } finally {
        await this.driver.releaseSessionResources(deviceId);
      }

      scanPhaseComplete = true;
      this.pendingReviews.set(ctx.job.taskId, {
        jobId: ctx.job.taskId,
        profileId: ctx.job.profileId,
        region: ctx.job.region,
        scannedAt: new Date().toISOString(),
        coveredPages: [...coveredPages],
        servants: collectedServants,
        inventoryItems: collectedItems,
        lowConfidenceItems: lowConf,
        conflicts,
        status: 'pending_review',
      });
    }

    // Phase B: Local-only follow-up computation (e.g., team matching / simulation) -> NEVER requires game!
    const remainingLocal = followUps.filter((u) => !completedSet.has(`local:${u}`));
    for (let i = 0; i < remainingLocal.length; i += 1) {
      const unitId = remainingLocal[i];
      if (ctx.signal.aborted) return;
      if (ctx.isPauseRequested()) {
        this.center.confirmPaused(ctx.job.taskId);
        return;
      }
      ctx.heartbeat();
      if (this.localFollowUpExecutor) {
        await this.localFollowUpExecutor(unitId, ctx.job);
      }
      completedSet.add(`local:${unitId}`);
      const isFinal = i === remainingLocal.length - 1;
      const commit = await ctx.commitUnit({
        stepId: 'local_compute',
        stageLabel: tai('ai.rt.scan.stageLocalCompute', '基于已保存快照继续本地计算'),
        unitId: `local:${unitId}`,
        dedupeKey: `local:${unitId}`,
        completed: completedSet.size,
        total: totalUnits,
        unit: tai('ai.rt.scan.unitStep', '步'),
        requiresGameNext: false,
        status: isFinal ? 'completed' : 'running',
        summary: isFinal
          ? tai('ai.rt.scan.allDoneSummary', '扫描与本地计算全部完成（{{completed}}/{{total}}）', {
              completed: completedSet.size,
              total: totalUnits,
            })
          : tai('ai.rt.scan.localDoneSummary', '已完成本地计算 {{completed}}/{{total}}', {
              completed: completedSet.size,
              total: totalUnits,
            }),
        statePatch: {
          scanPhaseComplete: true,
        },
      });
      if (!commit.ok) return;
    }
  }

  getReviewDraft(jobId: string): ScanReviewDraft | null {
    const draft = this.pendingReviews.get(jobId);
    return draft ? structuredClone(draft) : null;
  }

  /**
   * Player reviews scan draft (may correct values, accept partial results, or discard).
   * Unknown items are NEVER coerced to zero. Confirmed writeback merges into `AccountSnapshotStore`.
   */
  confirmScanReview(params: {
    jobId: string;
    decision: 'accept' | 'discard';
    acceptedServantIds?: string[];
    acceptedItemIds?: string[];
    corrections?: {
      inventory?: Record<string, number>;
    };
  }): { written: boolean; snapshotVersion?: number } {
    const draft = this.pendingReviews.get(params.jobId);
    if (!draft || draft.status !== 'pending_review') {
      return { written: false };
    }
    if (params.decision === 'discard') {
      draft.status = 'discarded';
      return { written: false };
    }

    const servantsToWrite = params.acceptedServantIds
      ? draft.servants.filter((s) => params.acceptedServantIds!.includes(s.instanceId))
      : draft.servants;
    const itemsToWrite = (
      params.acceptedItemIds
        ? draft.inventoryItems.filter((i) => params.acceptedItemIds!.includes(i.itemId))
        : draft.inventoryItems
    ).map((item) => {
      const corrected = params.corrections?.inventory?.[item.itemId];
      return corrected !== undefined
        ? {
            ...item,
            quantity: corrected,
            coverage: 'confirmed' as const,
            meta: { ...item.meta, manuallyCorrected: true },
          }
        : item;
    });

    const scope: ProfileScope = { profileId: draft.profileId, region: draft.region };
    const snap = this.snapshotStore.mergePartialScan(scope, {
      scanBatchId: draft.jobId,
      observedAt: draft.scannedAt,
      source: 'maa_scan',
      servants: servantsToWrite,
      inventory: itemsToWrite,
    });
    draft.status = 'accepted';
    return { written: true, snapshotVersion: snap.version };
  }
}
