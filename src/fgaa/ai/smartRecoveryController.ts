import type { IncidentRecorder } from './incidentRecorder';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';
import type { ProfileScope } from './types';
import { tai } from './aiLocaleText';
import { agentConsoleBridge } from '../agentConsole/agentConsoleBridge';

export type AllowedRecoverySemantic =
  | 'network_retry'
  | 'dismiss_info_popup'
  | 'cancel_uncommitted_selection'
  | 'resume_interrupted_battle'
  | 'advance_settlement_no_cost';

export type ForbiddenGameSemantic =
  | 'start_new_quest'
  | 'repeat_quest'
  | 'change_party'
  | 'cast_skill'
  | 'pick_card'
  | 'use_command_spell'
  | 'revive'
  | 'withdraw'
  | 'refill_ap'
  | 'summon_gacha'
  | 'shop_purchase'
  | 'event_exchange';

export const FORBIDDEN_RECOVERY_SEMANTICS = new Set<string>([
  'start_new_quest',
  'repeat_quest',
  'change_party',
  'cast_skill',
  'pick_card',
  'use_command_spell',
  'revive',
  'withdraw',
  'refill_ap',
  'summon_gacha',
  'shop_purchase',
  'event_exchange',
]);

export interface DetectedUiTarget {
  targetId: string;
  semantic: AllowedRecoverySemantic | ForbiddenGameSemantic | 'unknown';
  label: string;
  unique: boolean;
  visible: boolean;
}

export interface LiveDeviceSnapshot {
  connectionGeneration: number;
  displayId: number;
  orientation: 'landscape' | 'portrait';
  gamePackage: string;
  screenLocked: boolean;
  frameFresh: boolean;
  gameWindowOnlyConfirmed: boolean;
  currentPage: string;
  targets: DetectedUiTarget[];
  /** Simulated frame hash to detect screen change between capture and click. */
  frameSignature: string;
  /** Optional sanitized screenshot attachment for multimodal visual recovery. */
  screenshot?: { mimeType: string; data: string };
  /** Optional base64-encoded sanitized screenshot payload (alias for `screenshot.data`). */
  screenshotBase64?: string;
  /** MIME type of `screenshotBase64` (defaults to `image/jpeg` when omitted). */
  screenshotMimeType?: string;
  /** Optional alias for `screenshotBase64`. */
  imageBase64?: string;
  /** Optional alias for `screenshotMimeType`. */
  imageMimeType?: string;
}

export interface RecordingGameController {
  captureCurrentFrame(): LiveDeviceSnapshot;
  clickTarget(targetId: string, operationId: string, expectedDisplayId: number): {
    status: 'confirmed' | 'not_executed' | 'unknown';
    observedPageAfter: string;
  };
  /** Ensure original executor has no in-flight clicks before recovery takes exclusive control. */
  acquireExclusiveControl(runId: string): boolean;
  releaseExclusiveControl(runId: string): void;
}

export interface RecoveryRunGrant {
  grantId: string;
  kind: 'recovery_run' | 'chat_single_capture' | 'chat_single_click';
  runId: string;
  instanceId?: string;
  profileId: string;
  region: string;
  connectionGeneration: number;
  displayId: number;
  gamePackage: string;
  providerId: string;
  expiresAt: string;
  revoked: boolean;
  consumed: boolean;
  /** Single-click card locks one specific targetId. */
  lockedTargetId?: string;
  /** Per-fault and per-run budgets (spec defaults: 3 decisions, 3 uploads, 2 clicks, 60s, 3 faults). */
  maxDecisionsPerFault: number;
  maxUploadsPerFault: number;
  maxClicksPerFault: number;
  maxFaultsPerRun: number;
  maxFaultDurationMs: number;
  faultsHandled: number;
  currentFaultDecisions: number;
  currentFaultUploads: number;
  currentFaultClicks: number;
  currentFaultStartedAtMs: number;
}

export interface IssuedFrameLease {
  frameId: string;
  grantId: string;
  runId: string;
  connectionGeneration: number;
  displayId: number;
  orientation: string;
  frameSignature: string;
  issuedAtMs: number;
  expiresAtMs: number;
  allowedTargets: DetectedUiTarget[];
}

export interface RunTargetProgress {
  targetRuns: number;
  completedRuns: number;
  targetItemId?: string;
  targetItemCount?: number;
  currentItemCount?: number;
  settlementPendingReconcile?: boolean;
  userPausedOrStopped?: boolean;
  waitingManualSelection?: boolean;
}

export interface TraceStep {
  wave: number;
  turn: number;
  action: string;
  npAfter?: number;
  damage?: number;
  cards?: string[];
  note?: string;
}

/**
 * Host-side Smart Recovery authorization gate & exclusive game-tool controller.
 * Enforces every invariant from docs/ai/phase3-ai-recovery.md:
 * - Strict isolation between chat sessions and active recovery sessions
 * - Single-capture never grants click; single-click never grants capture
 * - Target-completion check before intervention (e.g. 10/10 settlement never triggers repeat quest)
 * - Immediate revocation on user stop/takeover/drift/rotation/disconnect
 * - One-time operationId idempotency + re-verification on latest frame before click
 * - Forbidden semantics permanently blocked (no refill/revive/withdraw/gacha/repeat_quest/skill/card)
 */
export class SmartRecoveryController {
  private readonly grants = new Map<string, RecoveryRunGrant>();
  private readonly frameLeases = new Map<string, IssuedFrameLease>();
  private readonly executedOperationIds = new Map<string, StructuredToolOutput>();
  private readonly activeArbiterGrants = new Map<string, { instanceId: string; grantId: string }>();
  private readonly controller: RecordingGameController;
  private readonly recorder?: IncidentRecorder;
  private grantSeq = 0;
  private frameSeq = 0;

  constructor(controller: RecordingGameController, recorder?: IncidentRecorder) {
    this.controller = controller;
    this.recorder = recorder;
  }

  private resolveGrantInstanceId(grant: RecoveryRunGrant): string {
    return grant.instanceId?.trim() || grant.profileId?.trim() || 'default';
  }

  private notifyHostArbiter(instanceId: string, grantId: string, active: boolean): void {
    try {
      void agentConsoleBridge
        .notifyAi6RecoveryState({ instanceId, grantId, active })
        .catch(() => {});
    } catch {
      // Gracefully no-op outside Tauri host / in browser unit tests.
    }
  }

  /** Authorize a recovery grant bound strictly to one task run, device generation, display, and game package. */
  createRecoveryRunGrant(params: {
    runId: string;
    instanceId?: string;
    scope: ProfileScope;
    connectionGeneration: number;
    displayId: number;
    gamePackage: string;
    providerId: string;
    expiresAt: string;
  }): RecoveryRunGrant {
    const grant: RecoveryRunGrant = {
      grantId: `grant_rec_${++this.grantSeq}`,
      kind: 'recovery_run',
      runId: params.runId,
      instanceId: params.instanceId ?? params.scope.profileId,
      profileId: params.scope.profileId,
      region: params.scope.region,
      connectionGeneration: params.connectionGeneration,
      displayId: params.displayId,
      gamePackage: params.gamePackage,
      providerId: params.providerId,
      expiresAt: params.expiresAt,
      revoked: false,
      consumed: false,
      maxDecisionsPerFault: 3,
      maxUploadsPerFault: 3,
      maxClicksPerFault: 2,
      maxFaultsPerRun: 3,
      maxFaultDurationMs: 60_000,
      faultsHandled: 0,
      currentFaultDecisions: 0,
      currentFaultUploads: 0,
      currentFaultClicks: 0,
      currentFaultStartedAtMs: Date.now(),
    };
    this.grants.set(grant.grantId, grant);
    return structuredClone(grant);
  }

  /** One-time chat capture card (cannot click; consumed after one capture). */
  createChatSingleCaptureGrant(params: {
    scope: ProfileScope;
    connectionGeneration: number;
    displayId: number;
    gamePackage: string;
    providerId: string;
    expiresAt: string;
  }): RecoveryRunGrant {
    const grant: RecoveryRunGrant = {
      grantId: `grant_cap_${++this.grantSeq}`,
      kind: 'chat_single_capture',
      runId: `chat_${this.grantSeq}`,
      profileId: params.scope.profileId,
      region: params.scope.region,
      connectionGeneration: params.connectionGeneration,
      displayId: params.displayId,
      gamePackage: params.gamePackage,
      providerId: params.providerId,
      expiresAt: params.expiresAt,
      revoked: false,
      consumed: false,
      maxDecisionsPerFault: 1,
      maxUploadsPerFault: 1,
      maxClicksPerFault: 0,
      maxFaultsPerRun: 1,
      maxFaultDurationMs: 30_000,
      faultsHandled: 0,
      currentFaultDecisions: 0,
      currentFaultUploads: 0,
      currentFaultClicks: 0,
      currentFaultStartedAtMs: Date.now(),
    };
    this.grants.set(grant.grantId, grant);
    return structuredClone(grant);
  }

  /** One-time chat click card (cannot capture; locked to one targetId; consumed after one click). */
  createChatSingleClickGrant(params: {
    scope: ProfileScope;
    connectionGeneration: number;
    displayId: number;
    gamePackage: string;
    providerId: string;
    lockedTargetId: string;
    expiresAt: string;
  }): RecoveryRunGrant {
    const grant: RecoveryRunGrant = {
      grantId: `grant_clk_${++this.grantSeq}`,
      kind: 'chat_single_click',
      runId: `chat_${this.grantSeq}`,
      profileId: params.scope.profileId,
      region: params.scope.region,
      connectionGeneration: params.connectionGeneration,
      displayId: params.displayId,
      gamePackage: params.gamePackage,
      providerId: params.providerId,
      lockedTargetId: params.lockedTargetId,
      expiresAt: params.expiresAt,
      revoked: false,
      consumed: false,
      maxDecisionsPerFault: 1,
      maxUploadsPerFault: 0,
      maxClicksPerFault: 1,
      maxFaultsPerRun: 1,
      maxFaultDurationMs: 30_000,
      faultsHandled: 0,
      currentFaultDecisions: 0,
      currentFaultUploads: 0,
      currentFaultClicks: 0,
      currentFaultStartedAtMs: Date.now(),
    };
    this.grants.set(grant.grantId, grant);
    return structuredClone(grant);
  }

  /** Revoke grant immediately (e.g., user stop, takeover, task end, or host restart). */
  revokeGrant(grantId: string): void {
    const g = this.grants.get(grantId);
    if (g) {
      g.revoked = true;
      this.controller.releaseExclusiveControl(g.runId);
      const activeArbiter = this.activeArbiterGrants.get(grantId);
      if (activeArbiter) {
        this.activeArbiterGrants.delete(grantId);
        this.notifyHostArbiter(activeArbiter.instanceId, activeArbiter.grantId, false);
      }
    }
    for (const [fid, lease] of this.frameLeases.entries()) {
      if (lease.grantId === grantId) this.frameLeases.delete(fid);
    }
  }

  /** Revoke all grants on host process restart. */
  revokeAllOnRestart(): void {
    for (const g of this.grants.values()) {
      g.revoked = true;
    }
    for (const activeArbiter of this.activeArbiterGrants.values()) {
      this.notifyHostArbiter(activeArbiter.instanceId, activeArbiter.grantId, false);
    }
    this.activeArbiterGrants.clear();
    this.frameLeases.clear();
  }

  /**
   * Check whether AI recovery may intervene for a stalled run.
   * Never intervenes if goal already reached, user paused/stopped, waiting manual action, or settlement uncertain.
   */
  shouldIntervene(progress: RunTargetProgress, localRecoveryExhausted: boolean): {
    allow: boolean;
    reason: string;
  } {
    if (progress.userPausedOrStopped) {
      return { allow: false, reason: 'USER_STOPPED_OR_PAUSED' };
    }
    if (progress.waitingManualSelection) {
      return { allow: false, reason: 'WAITING_MANUAL_OPERATION' };
    }
    if (progress.completedRuns >= progress.targetRuns) {
      return { allow: false, reason: 'RUN_TARGET_ALREADY_REACHED' };
    }
    if (
      progress.targetItemId &&
      progress.targetItemCount !== undefined &&
      (progress.currentItemCount ?? 0) >= progress.targetItemCount
    ) {
      return { allow: false, reason: 'MATERIAL_TARGET_ALREADY_REACHED' };
    }
    if (progress.settlementPendingReconcile) {
      return { allow: false, reason: 'RECONCILE_SETTLEMENT_FIRST' };
    }
    if (!localRecoveryExhausted) {
      return { allow: false, reason: 'RUN_LOCAL_RECOVERY_RULES_FIRST' };
    }
    return { allow: true, reason: 'ELIGIBLE_FOR_AI_RECOVERY' };
  }

  beginFaultRecovery(grantId: string, nowMs = Date.now()): { ok: boolean; reason?: string } {
    const grant = this.grants.get(grantId);
    if (!grant || grant.kind !== 'recovery_run' || grant.revoked) {
      return { ok: false, reason: 'GRANT_INVALID_OR_REVOKED' };
    }
    if (grant.faultsHandled >= grant.maxFaultsPerRun) {
      return { ok: false, reason: 'RUN_FAULT_BUDGET_EXHAUSTED' };
    }
    if (!this.controller.acquireExclusiveControl(grant.runId)) {
      return { ok: false, reason: 'EXCLUSIVE_CONTROL_UNAVAILABLE' };
    }
    const instanceId = this.resolveGrantInstanceId(grant);
    this.activeArbiterGrants.set(grant.grantId, { instanceId, grantId: grant.grantId });
    this.notifyHostArbiter(instanceId, grant.grantId, true);
    grant.faultsHandled += 1;
    grant.currentFaultDecisions = 0;
    grant.currentFaultUploads = 0;
    grant.currentFaultClicks = 0;
    grant.currentFaultStartedAtMs = nowMs;
    return { ok: true };
  }

  /** Explicitly release exclusive recovery control and notify the host RunControlArbiter (T16). */
  endFaultRecovery(grantId: string): void {
    const grant = this.grants.get(grantId);
    if (grant) {
      this.controller.releaseExclusiveControl(grant.runId);
    }
    const activeArbiter = this.activeArbiterGrants.get(grantId);
    if (activeArbiter) {
      this.activeArbiterGrants.delete(grantId);
      this.notifyHostArbiter(activeArbiter.instanceId, activeArbiter.grantId, false);
    }
  }

  /**
   * Executes a recovery callback under exclusive AI-6 control and guarantees host RunControlArbiter
   * release in `finally` even when the callback throws.
   */
  async runWithExclusiveRecovery<T>(
    grantId: string,
    task: () => Promise<T> | T,
    nowMs = Date.now(),
  ): Promise<T> {
    const acquired = this.beginFaultRecovery(grantId, nowMs);
    if (!acquired.ok) {
      throw new Error(acquired.reason ?? 'EXCLUSIVE_CONTROL_UNAVAILABLE');
    }
    try {
      return await task();
    } finally {
      this.endFaultRecovery(grantId);
    }
  }

  captureGame(params: {
    grantId: string;
    sessionScope: 'chat' | 'recovery' | 'mcp';
    scope: ProfileScope;
    purpose: string;
    incidentId?: string;
    nowMs?: number;
  }): StructuredToolOutput {
    const nowMs = params.nowMs ?? Date.now();
    if (params.sessionScope === 'mcp') {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.mcpCaptureDenied', '外部 MCP 客户端禁止调用 game.capture'),
        failureReason: 'MCP_FORBIDDEN',
      };
    }
    const grant = this.grants.get(params.grantId);
    if (!grant || grant.revoked || grant.consumed) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.captureGrantInvalid', '截图授权无效、已撤销或已消费'),
        failureReason: 'GRANT_INVALID',
      };
    }
    if (grant.profileId !== params.scope.profileId || grant.region !== params.scope.region) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.grantProfileMismatch', '授权档案与当前会话不匹配'),
        failureReason: 'GRANT_PROFILE_MISMATCH',
      };
    }
    if (Date.parse(grant.expiresAt) < nowMs) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.captureGrantExpired', '截图授权已过期'),
        failureReason: 'GRANT_EXPIRED',
      };
    }
    // Chat cannot borrow an active recovery_run grant!
    if (params.sessionScope === 'chat' && grant.kind !== 'chat_single_capture') {
      return {
        status: 'denied',
        summary: tai(
          'ai.tools.rec.chatNoBorrowCapture',
          '普通对话不可借用修复会话授权或点击授权读取游戏截图',
        ),
        failureReason: 'SCOPE_ISOLATION_VIOLATION',
      };
    }
    if (grant.kind === 'chat_single_click') {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.clickNoCapture', '单次点击授权不附送截图权限'),
        failureReason: 'CLICK_GRANT_NO_CAPTURE',
      };
    }
    if (grant.kind === 'recovery_run') {
      if (nowMs - grant.currentFaultStartedAtMs > grant.maxFaultDurationMs) {
        return {
          status: 'denied',
          summary: tai('ai.tools.rec.faultTimeout', '单故障 60 秒恢复超时'),
          failureReason: 'FAULT_TIMEOUT',
        };
      }
      if (grant.currentFaultUploads >= grant.maxUploadsPerFault) {
        return {
          status: 'denied',
          summary: tai('ai.tools.rec.uploadBudgetExhausted', '单故障截图上传次数已达上限 (3)'),
          failureReason: 'UPLOAD_BUDGET_EXHAUSTED',
        };
      }
    }

    const frame = this.controller.captureCurrentFrame();
    if (frame.screenLocked || !frame.frameFresh || !frame.gameWindowOnlyConfirmed) {
      return {
        status: 'denied',
        summary: tai(
          'ai.tools.rec.frameUnsafe',
          '当前画面锁屏、过期或无法确认仅含目标游戏窗口，拒绝向模型发送截图',
        ),
        failureReason: 'FRAME_UNSAFE_OR_STALE',
      };
    }
    if (
      frame.connectionGeneration !== grant.connectionGeneration ||
      frame.displayId !== grant.displayId ||
      frame.gamePackage !== grant.gamePackage
    ) {
      return {
        status: 'denied',
        summary: tai(
          'ai.tools.rec.displayDrift',
          '设备连接代次、显示器或前景游戏包已变化（禁止跨屏回落），拒绝取帧',
        ),
        failureReason: 'DISPLAY_OR_PACKAGE_DRIFT',
      };
    }

    // Issue only safe, unique, visible targets; never expose forbidden semantics
    const allowedTargets = frame.targets.filter(
      (t) => t.visible && t.unique && !FORBIDDEN_RECOVERY_SEMANTICS.has(t.semantic) && t.semantic !== 'unknown',
    );
    const frameId = `frame_${++this.frameSeq}`;
    this.frameLeases.set(frameId, {
      frameId,
      grantId: grant.grantId,
      runId: grant.runId,
      connectionGeneration: frame.connectionGeneration,
      displayId: frame.displayId,
      orientation: frame.orientation,
      frameSignature: frame.frameSignature,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 15_000,
      allowedTargets,
    });

    grant.currentFaultUploads += 1;
    if (grant.kind === 'chat_single_capture') {
      grant.consumed = true;
    }

    if (params.incidentId && this.recorder) {
      this.recorder.appendRecoveryAttempt(params.incidentId, {
        relativeMs: nowMs - grant.currentFaultStartedAtMs,
        timestamp: new Date(nowMs).toISOString(),
        phase: 'recovery',
        actor: 'ai_recovery',
        actionId: `game.capture:${params.purpose}`,
        expected: tai('ai.tools.rec.captureExpected', '获取脱敏游戏画面与候选目标'),
        observed: tai('ai.tools.rec.captureObserved', '签发 {{frameId}}，可选安全目标 {{count}} 个', {
          frameId,
          count: allowedTargets.length,
        }),
        outcome: 'ok',
        attemptState: 'ai_suggested',
      });
    }

    const rawImgData =
      frame.screenshot?.data?.trim() ||
      frame.screenshotBase64?.trim() ||
      frame.imageBase64?.trim() ||
      '';
    const rawImgMime =
      frame.screenshot?.mimeType?.trim() ||
      frame.screenshotMimeType?.trim() ||
      frame.imageMimeType?.trim() ||
      'image/jpeg';
    const screenshotImages = rawImgData
      ? [{ mimeType: rawImgMime, data: rawImgData }]
      : undefined;

    return {
      status: 'ok',
      summary: tai(
        'ai.tools.rec.captureSummary',
        '已截取脱敏画面 {{frameId}}（{{page}}，合法目标 {{count}} 个）',
        { frameId, page: frame.currentPage, count: allowedTargets.length },
      ),
      data: {
        frameId,
        currentPage: frame.currentPage,
        displayId: frame.displayId,
        orientation: frame.orientation,
        redacted: true,
        targets: allowedTargets,
      },
      ...(screenshotImages ? { images: screenshotImages } : {}),
    };
  }

  clickGame(params: {
    grantId: string;
    sessionScope: 'chat' | 'recovery' | 'mcp';
    scope: ProfileScope;
    frameId: string;
    targetId: string;
    operationId: string;
    purpose: string;
    incidentId?: string;
    nowMs?: number;
  }): StructuredToolOutput {
    const nowMs = params.nowMs ?? Date.now();
    if (params.sessionScope === 'mcp') {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.mcpClickDenied', '外部 MCP 客户端禁止调用 game.click'),
        failureReason: 'MCP_FORBIDDEN',
      };
    }
    if (!params.operationId.trim()) {
      return {
        status: 'failed',
        summary: tai('ai.tools.rec.missingOpId', '缺少一次性 operationId'),
        failureReason: 'MISSING_OPERATION_ID',
      };
    }
    if (this.executedOperationIds.has(params.operationId)) {
      return structuredClone(this.executedOperationIds.get(params.operationId)!);
    }

    const grant = this.grants.get(params.grantId);
    if (!grant || grant.revoked || grant.consumed) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.clickGrantInvalid', '点击授权无效、已撤销或已消费'),
        failureReason: 'GRANT_INVALID',
      };
    }
    if (grant.profileId !== params.scope.profileId || grant.region !== params.scope.region) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.grantMismatchShort', '授权档案不匹配'),
        failureReason: 'GRANT_PROFILE_MISMATCH',
      };
    }
    if (Date.parse(grant.expiresAt) < nowMs) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.clickGrantExpired', '点击授权已过期'),
        failureReason: 'GRANT_EXPIRED',
      };
    }
    if (grant.kind === 'chat_single_capture') {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.captureNoClick', '单次截图授权不可用于点击游戏'),
        failureReason: 'CAPTURE_GRANT_NO_CLICK',
      };
    }
    if (params.sessionScope === 'chat' && grant.kind !== 'chat_single_click') {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.chatNoBorrowClick', '普通对话不可借用修复会话授权点击游戏'),
        failureReason: 'SCOPE_ISOLATION_VIOLATION',
      };
    }
    if (grant.kind === 'chat_single_click' && grant.lockedTargetId !== params.targetId) {
      return {
        status: 'denied',
        summary: tai(
          'ai.tools.rec.lockedTargetMismatch',
          '单次点击授权仅允许目标 {{locked}}，拒绝 {{actual}}',
          { locked: grant.lockedTargetId, actual: params.targetId },
        ),
        failureReason: 'LOCKED_TARGET_MISMATCH',
      };
    }
    if (grant.kind === 'recovery_run') {
      if (nowMs - grant.currentFaultStartedAtMs > grant.maxFaultDurationMs) {
        return {
          status: 'denied',
          summary: tai('ai.tools.rec.faultTimeoutClick', '单故障恢复超时，禁止新点击'),
          failureReason: 'FAULT_TIMEOUT',
        };
      }
      if (grant.currentFaultClicks >= grant.maxClicksPerFault) {
        return {
          status: 'denied',
          summary: tai('ai.tools.rec.clickBudgetExhausted', '单故障点击次数已达上限 (2)'),
          failureReason: 'CLICK_BUDGET_EXHAUSTED',
        };
      }
    }

    // Verify frame lease (for recovery_run) and re-verify on the LATEST live frame!
    const lease = this.frameLeases.get(params.frameId);
    if (grant.kind === 'recovery_run') {
      if (!lease || lease.grantId !== grant.grantId || lease.expiresAtMs < nowMs) {
        return {
          status: 'denied',
          summary: tai('ai.tools.rec.staleFrameId', 'frameId 无效或已过期，禁止用旧画面点击'),
          failureReason: 'STALE_FRAME_ID',
        };
      }
    }

    const latest = this.controller.captureCurrentFrame();
    if (
      latest.screenLocked ||
      !latest.frameFresh ||
      latest.connectionGeneration !== grant.connectionGeneration ||
      latest.displayId !== grant.displayId ||
      latest.gamePackage !== grant.gamePackage
    ) {
      return {
        status: 'denied',
        summary: tai(
          'ai.tools.rec.liveDriftClick',
          '最新帧检测到锁屏、切屏、连接代次或显示器漂移，已阻断点击',
        ),
        failureReason: 'LIVE_REVERIFY_DRIFT',
      };
    }
    if (lease && (latest.orientation !== lease.orientation || latest.frameSignature !== lease.frameSignature)) {
      return {
        status: 'denied',
        summary: tai(
          'ai.tools.rec.screenChangedClick',
          '屏幕已旋转或界面已变化（玩家可能已接管），旧目标失效，拒绝点击',
        ),
        failureReason: 'SCREEN_CHANGED_BEFORE_CLICK',
      };
    }

    const liveTarget = latest.targets.find((t) => t.targetId === params.targetId);
    if (!liveTarget || !liveTarget.visible || !liveTarget.unique) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.targetNotUnique', '目标在最新帧中不存在或不唯一'),
        failureReason: 'TARGET_NOT_UNIQUE',
      };
    }
    if (FORBIDDEN_RECOVERY_SEMANTICS.has(liveTarget.semantic) || liveTarget.semantic === 'unknown') {
      return {
        status: 'denied',
        summary: tai(
          'ai.tools.rec.forbiddenSemantic',
          '目标语义 "{{semantic}}" 属于禁止自动执行的敏感/消费操作',
          { semantic: liveTarget.semantic },
        ),
        failureReason: `FORBIDDEN_SEMANTIC:${liveTarget.semantic}`,
      };
    }

    // Re-check revocation right before dispatch (handles concurrent stop+click race)
    if (grant.revoked) {
      return {
        status: 'denied',
        summary: tai('ai.tools.rec.revokedBeforeDispatch', '派发前授权已被撤销'),
        failureReason: 'REVOKED_BEFORE_DISPATCH',
      };
    }

    const clickRes = this.controller.clickTarget(liveTarget.targetId, params.operationId, grant.displayId);
    grant.currentFaultClicks += 1;
    if (grant.kind === 'chat_single_click') {
      grant.consumed = true;
    }

    if (params.incidentId && this.recorder) {
      this.recorder.appendRecoveryAttempt(params.incidentId, {
        relativeMs: nowMs - grant.currentFaultStartedAtMs,
        timestamp: new Date(nowMs).toISOString(),
        phase: 'recovery',
        actor: 'ai_recovery',
        actionId: `game.click:${liveTarget.targetId}`,
        expected: params.purpose,
        observed: tai('ai.tools.rec.clickObserved', '点击结果={{status}}，点击后页面={{page}}', {
          status: clickRes.status,
          page: clickRes.observedPageAfter,
        }),
        outcome: clickRes.status === 'confirmed' ? 'recovered' : 'unknown',
        attemptState: clickRes.status === 'confirmed' ? 'confirmed' : 'unknown_outcome',
      });
    }

    const out: StructuredToolOutput = {
      status: clickRes.status === 'confirmed' ? 'ok' : 'failed',
      summary: tai(
        'ai.tools.rec.clickSummary',
        '已执行单次点击 {{label}}：{{status}}（新页面：{{page}}）',
        {
          label: liveTarget.label,
          status: clickRes.status,
          page: clickRes.observedPageAfter,
        },
      ),
      data: {
        operationId: params.operationId,
        targetId: liveTarget.targetId,
        semantic: liveTarget.semantic,
        result: clickRes.status,
        observedPageAfter: clickRes.observedPageAfter,
      },
    };
    this.executedOperationIds.set(params.operationId, out);
    return structuredClone(out);
  }
}

/**
 * Compare simulated trace vs live run trace to find the earliest divergence step.
 */
export function diffBattleTraces(
  simulated: TraceStep[],
  actual: TraceStep[],
): {
  matched: boolean;
  firstDivergenceIndex: number | null;
  simulatedStep?: TraceStep;
  actualStep?: TraceStep;
  likelyCause?: string;
} {
  const len = Math.max(simulated.length, actual.length);
  for (let i = 0; i < len; i += 1) {
    const sim = simulated[i];
    const act = actual[i];
    if (!sim || !act) {
      return {
        matched: false,
        firstDivergenceIndex: i,
        simulatedStep: sim,
        actualStep: act,
        likelyCause: !act
          ? tai('ai.tools.rec.traceMissingSteps', '实战提前中断或缺少后续步骤')
          : tai('ai.tools.rec.traceExtraSteps', '实战出现计划外额外步骤'),
      };
    }
    if (sim.wave !== act.wave || sim.turn !== act.turn || sim.action !== act.action) {
      return {
        matched: false,
        firstDivergenceIndex: i,
        simulatedStep: sim,
        actualStep: act,
        likelyCause: tai(
          'ai.tools.rec.traceActionDiff',
          '动作或回合分歧：预期 W{{simWave}}T{{simTurn}} {{simAction}}，实际 W{{actWave}}T{{actTurn}} {{actAction}}',
          {
            simWave: sim.wave,
            simTurn: sim.turn,
            simAction: sim.action,
            actWave: act.wave,
            actTurn: act.turn,
            actAction: act.action,
          },
        ),
      };
    }
    if (sim.npAfter !== undefined && act.npAfter !== undefined && Math.abs(sim.npAfter - act.npAfter) >= 5) {
      return {
        matched: false,
        firstDivergenceIndex: i,
        simulatedStep: sim,
        actualStep: act,
        likelyCause: tai(
          'ai.tools.rec.traceNpDiff',
          '充能分歧（预期 {{simNp}}% vs 实际 {{actNp}}%）：请核对技能强化版本、被动或助战礼装',
          { simNp: sim.npAfter, actNp: act.npAfter },
        ),
      };
    }
    if (sim.damage !== undefined && act.damage !== undefined && act.damage < sim.damage * 0.95) {
      return {
        matched: false,
        firstDivergenceIndex: i,
        simulatedStep: sim,
        actualStep: act,
        likelyCause: tai(
          'ai.tools.rec.traceDamageDiff',
          '伤害低于模拟下界（预期 >={{simDmg}} vs 实际 {{actDmg}}）：请核对星图节点、礼装等级或克制',
          { simDmg: sim.damage, actDmg: act.damage },
        ),
      };
    }
  }
  return { matched: true, firstDivergenceIndex: null };
}

export function registerRecoveryAndTraceTools(
  registry: HostToolRegistry,
  recovery: SmartRecoveryController,
): void {
  registry.register({
    name: 'battle.traceDiff',
    label: tai('ai.tools.rec.traceDiffLabel', '对照实战日志与模拟轨迹'),
    description: 'Align live battle logs against simulated trace and pinpoint the first divergence.',
    effect: 'local_compute',
    allowedScopes: ['chat', 'recovery', 'mcp'],
    parameters: {
      type: 'object',
      properties: {
        simulated: {
          type: 'array',
          description: 'Expected step-by-step simulated battle trace',
          items: {
            type: 'object',
            properties: {
              wave: { type: 'number', description: 'Wave number (1-based)' },
              turn: { type: 'number', description: 'Turn number (1-based)' },
              action: { type: 'string', description: 'Skill / NP / card action label' },
              npAfter: { type: 'number', description: 'Expected NP percentage after step' },
              damage: { type: 'number', description: 'Expected minimum damage floor' },
              cards: { type: 'array', items: { type: 'string' } },
              note: { type: 'string' },
            },
            required: ['wave', 'turn', 'action'],
            additionalProperties: false,
          },
        },
        actual: {
          type: 'array',
          description: 'Observed step-by-step live battle trace',
          items: {
            type: 'object',
            properties: {
              wave: { type: 'number', description: 'Wave number (1-based)' },
              turn: { type: 'number', description: 'Turn number (1-based)' },
              action: { type: 'string', description: 'Observed skill / NP / card action label' },
              npAfter: { type: 'number', description: 'Observed NP percentage after step' },
              damage: { type: 'number', description: 'Observed damage dealt' },
              cards: { type: 'array', items: { type: 'string' } },
              note: { type: 'string' },
            },
            required: ['wave', 'turn', 'action'],
            additionalProperties: false,
          },
        },
      },
      required: ['simulated', 'actual'],
      additionalProperties: false,
    },
    execute: (params): StructuredToolOutput => {
      const diff = diffBattleTraces(
        (params.simulated as TraceStep[]) ?? [],
        (params.actual as TraceStep[]) ?? [],
      );
      return {
        status: 'ok',
        summary: diff.matched
          ? tai('ai.tools.rec.traceMatched', '实战轨迹与模拟完全一致')
          : tai('ai.tools.rec.traceDiverged', '在第 {{step}} 步发现首次分歧：{{cause}}', {
              step: (diff.firstDivergenceIndex ?? 0) + 1,
              cause: diff.likelyCause,
            }),
        data: diff,
      };
    },
  });

  // Privileged game tools: NEVER allowed in MCP, strictly gated by grant + scope inside SmartRecoveryController
  registry.register({
    name: 'game.capture',
    label: tai('ai.tools.rec.captureToolLabel', '受控截取脱敏游戏画面'),
    description: 'Capture one redacted frame from the bound MaaFramework controller under an explicit recovery or single-capture grant.',
    effect: 'privileged_game_read',
    allowedScopes: ['recovery', 'chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        grantId: { type: 'string' },
        purpose: { type: 'string' },
        incidentId: { type: 'string' },
      },
      required: ['grantId', 'purpose'],
      additionalProperties: false,
    },
    execute: (params, ctx) =>
      recovery.captureGame({
        grantId: String(params.grantId),
        sessionScope: ctx.sessionScope,
        scope: ctx.scope,
        purpose: String(params.purpose),
        incidentId: params.incidentId ? String(params.incidentId) : undefined,
      }),
  });

  registry.register({
    name: 'game.click',
    label: tai('ai.tools.rec.clickToolLabel', '受控执行宿主复核的单次点击'),
    description: 'Dispatch one host-verified click by issued frameId, targetId, and one-time operationId.',
    effect: 'privileged_game_input',
    allowedScopes: ['recovery', 'chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        grantId: { type: 'string' },
        frameId: { type: 'string' },
        targetId: { type: 'string' },
        operationId: { type: 'string' },
        purpose: { type: 'string' },
        incidentId: { type: 'string' },
      },
      required: ['grantId', 'frameId', 'targetId', 'operationId', 'purpose'],
      additionalProperties: false,
    },
    execute: (params, ctx) =>
      recovery.clickGame({
        grantId: String(params.grantId),
        sessionScope: ctx.sessionScope,
        scope: ctx.scope,
        frameId: String(params.frameId),
        targetId: String(params.targetId),
        operationId: String(params.operationId),
        purpose: String(params.purpose),
        incidentId: params.incidentId ? String(params.incidentId) : undefined,
      }),
  });
}
