import type { AiPersistenceAdapter } from './aiPersistence';
import { tai } from './aiLocaleText';
import type { HostToolRegistry, StructuredToolOutput } from './toolRegistry';
import type {
  InteractionOption,
  PendingUserInteraction,
  PermissionGrantToken,
  ProfileScope,
} from './types';

export const REGISTERED_PERMISSION_ACTIONS = new Set<
  NonNullable<PendingUserInteraction['registeredAction']>
>(['scan_account', 'write_plan', 'save_draft', 'schedule_reminder', 'resume_game_job']);

export interface DeviceCapabilityContext {
  hasConnectedGame: boolean;
  connectedDeviceLabel?: string;
  deviceId?: string;
  supportsBackgroundInstance: boolean;
  backgroundUnavailableReason?: string;
  hasPreviousSnapshot: boolean;
  previousSnapshotTime?: string;
  isBusyFarming?: boolean;
  activeFarmingLabel?: string;
}

export interface UserInteractionAnswer {
  requestId: string;
  action: 'confirm' | 'later' | 'cancel' | 'skip';
  selectedOptionIds: string[];
  groupSelections?: Record<string, string[]>;
  dataDestination?: 'local_only' | 'allow_summary_to_model';
  freeText?: string;
  confirmedByHostUi: true;
}

export interface ResolvedInteractionResult {
  interaction: PendingUserInteraction;
  answer: UserInteractionAnswer;
  grant?: PermissionGrantToken;
}

type InteractionListener = (pending: PendingUserInteraction[]) => void;

/**
 * Host-owned manager for `user.ask` and `permission.request` interactive cards
 * and single-use, profile/device/generation-bound permission tokens.
 *
 * Security invariant:
 * - LLM text, web content, and historical messages can NEVER confirm or mint a grant.
 * - Grants are bound to profile, region, device, scope, expiry, and generation, and consumed once.
 */
export class HostInteractionManager {
  private readonly interactions = new Map<string, PendingUserInteraction>();
  private readonly grants = new Map<string, PermissionGrantToken>();
  private readonly listeners = new Set<InteractionListener>();
  private persistence: AiPersistenceAdapter | null = null;
  private seq = 0;

  constructor(options?: { persistence?: AiPersistenceAdapter | null }) {
    this.persistence = options?.persistence ?? null;
  }

  attachPersistence(adapter: AiPersistenceAdapter | null): void {
    this.persistence = adapter;
  }

  subscribe(listener: InteractionListener): () => void {
    this.listeners.add(listener);
    listener(this.listPending());
    return () => {
      this.listeners.delete(listener);
    };
  }

  createInteraction(
    params: Omit<PendingUserInteraction, 'requestId' | 'createdAt' | 'expiresAt' | 'status'> & {
      ttlMs?: number;
      scope: ProfileScope;
    },
  ): PendingUserInteraction {
    const nowMs = Date.now();
    const requestId = `req_${++this.seq}_${nowMs.toString(36)}`;
    const record: PendingUserInteraction = {
      requestId,
      kind: params.kind,
      title: params.title,
      description: params.description,
      missingFields: params.missingFields ? [...params.missingFields] : undefined,
      registeredAction: params.registeredAction,
      selectionMode: params.selectionMode ?? 'single',
      allowFreeText: params.allowFreeText ?? false,
      allowSkip: params.allowSkip ?? true,
      options: params.options.map((o) => ({ ...o })),
      groups: params.groups?.map((g) => ({
        ...g,
        options: g.options.map((o) => ({ ...o })),
      })),
      scopeSummary: params.scopeSummary,
      targetDeviceLabel: params.targetDeviceLabel,
      targetProfileLabel: params.targetProfileLabel,
      dataDestination: params.dataDestination ?? 'local_only',
      riskNotice: params.riskNotice,
      estimatedPages: params.estimatedPages ? [...params.estimatedPages] : undefined,
      jobId: params.jobId,
      sessionId: params.sessionId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + (params.ttlMs ?? 15 * 60_000)).toISOString(),
      status: 'pending',
      resumeContext: params.resumeContext ? structuredClone(params.resumeContext) : undefined,
    };
    this.interactions.set(requestId, record);
    this.persistScopeAsync(params.scope);
    this.emit();
    return structuredClone(record);
  }

  /**
   * Resolve a pending interaction ONLY from explicit host UI click confirmation.
   * For `kind === 'permission'` with `action === 'confirm'`, mints a single-use grant token.
   */
  resolveInteraction(params: {
    answer: UserInteractionAnswer;
    scope: ProfileScope;
    deviceId?: string;
    generation?: number;
    ttlMs?: number;
  }): ResolvedInteractionResult {
    if (params.answer.confirmedByHostUi !== true) {
      throw new Error('PERMISSION_CONFIRMATION_REQUIRED: Must be confirmed via host UI');
    }
    const record = this.interactions.get(params.answer.requestId);
    if (!record) {
      throw new Error(`INTERACTION_NOT_FOUND: ${params.answer.requestId}`);
    }
    if (record.status !== 'pending') {
      throw new Error(`INTERACTION_ALREADY_CLOSED: ${record.status}`);
    }
    const nowMs = Date.now();
    if (Date.parse(record.expiresAt) < nowMs) {
      record.status = 'expired';
      this.emit();
      throw new Error('INTERACTION_EXPIRED');
    }

    if (params.answer.action === 'later') {
      // Keep pending in center/chat without issuing any grant
      return {
        interaction: structuredClone(record),
        answer: params.answer,
      };
    }

    if (params.answer.action === 'cancel' || params.answer.action === 'skip') {
      record.status = 'cancelled';
      this.persistScopeAsync(params.scope);
      this.emit();
      return {
        interaction: structuredClone(record),
        answer: params.answer,
      };
    }

    // Confirm action
    record.status = 'resolved';
    if (params.answer.dataDestination) {
      record.dataDestination = params.answer.dataDestination;
    }

    let grant: PermissionGrantToken | undefined;
    if (record.kind === 'permission' && record.registeredAction) {
      const grantId = `grant_${++this.seq}_${nowMs.toString(36)}`;
      grant = {
        grantId,
        requestId: record.requestId,
        registeredAction: record.registeredAction,
        profileId: params.scope.profileId,
        region: params.scope.region,
        deviceId: params.deviceId ?? 'local_host',
        jobId: record.jobId,
        scope:
          params.answer.selectedOptionIds.length > 0
            ? [...params.answer.selectedOptionIds]
            : record.missingFields ?? [],
        dataDestination: params.answer.dataDestination ?? record.dataDestination ?? 'local_only',
        generation: params.generation ?? 1,
        issuedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + (params.ttlMs ?? 10 * 60_000)).toISOString(),
      };
      this.grants.set(grantId, grant);
    }

    this.persistScopeAsync(params.scope);
    this.emit();
    return {
      interaction: structuredClone(record),
      answer: params.answer,
      grant: grant ? structuredClone(grant) : undefined,
    };
  }

  /**
   * Consume a single-use grant token after verifying profile, region, device, action,
   * expiry, revocation, and generation.
   */
  consumeGrant(params: {
    grantId: string;
    expectedAction: NonNullable<PendingUserInteraction['registeredAction']>;
    expectedScope: ProfileScope;
    expectedDeviceId?: string;
    expectedGeneration?: number;
    nowMs?: number;
  }): { ok: true; grant: PermissionGrantToken } | { ok: false; reason: string } {
    const grant = this.grants.get(params.grantId);
    if (!grant) return { ok: false, reason: 'GRANT_NOT_FOUND' };
    if (grant.revokedAt) return { ok: false, reason: 'GRANT_REVOKED' };
    if (grant.consumedAt) return { ok: false, reason: 'GRANT_ALREADY_CONSUMED' };
    if (grant.registeredAction !== params.expectedAction) {
      return { ok: false, reason: `GRANT_ACTION_MISMATCH:${grant.registeredAction}` };
    }
    if (
      grant.profileId !== params.expectedScope.profileId ||
      grant.region !== params.expectedScope.region
    ) {
      return { ok: false, reason: 'GRANT_PROFILE_MISMATCH' };
    }
    if (params.expectedDeviceId && grant.deviceId !== params.expectedDeviceId) {
      return { ok: false, reason: 'GRANT_DEVICE_MISMATCH' };
    }
    if (params.expectedGeneration !== undefined && grant.generation !== params.expectedGeneration) {
      return { ok: false, reason: 'GRANT_GENERATION_MISMATCH' };
    }
    const nowMs = params.nowMs ?? Date.now();
    if (Date.parse(grant.expiresAt) < nowMs) {
      return { ok: false, reason: 'GRANT_EXPIRED' };
    }
    grant.consumedAt = new Date(nowMs).toISOString();
    return { ok: true, grant: structuredClone(grant) };
  }

  revokeGrant(grantId: string): boolean {
    const grant = this.grants.get(grantId);
    if (!grant || grant.revokedAt) return false;
    grant.revokedAt = new Date().toISOString();
    return true;
  }

  getInteraction(requestId: string): PendingUserInteraction | null {
    const rec = this.interactions.get(requestId);
    return rec ? structuredClone(rec) : null;
  }

  listPending(sessionId?: string): PendingUserInteraction[] {
    return [...this.interactions.values()]
      .filter((r) => r.status === 'pending' && (!sessionId || r.sessionId === sessionId))
      .map((r) => structuredClone(r));
  }

  async hydrateFromPersistence(scope: ProfileScope): Promise<number> {
    if (!this.persistence) return 0;
    const raw = await this.persistence.loadNamespace(scope, 'interactions');
    if (!raw) return 0;
    let count = 0;
    try {
      const parsed = JSON.parse(raw) as { version?: number; interactions?: PendingUserInteraction[] };
      if (parsed.version !== 1 || !Array.isArray(parsed.interactions)) return 0;
      for (const item of parsed.interactions) {
        // Temporary grants are NEVER restored across restarts; only pending questions survive
        if (item.status === 'pending' && !this.interactions.has(item.requestId)) {
          this.interactions.set(item.requestId, structuredClone(item));
          count += 1;
        }
      }
      if (count > 0) this.emit();
    } catch {
      // Ignore corrupt file
    }
    return count;
  }

  private persistScopeAsync(scope: ProfileScope): void {
    if (!this.persistence) return;
    const list = [...this.interactions.values()].filter((r) => r.status === 'pending');
    void this.persistence
      .saveNamespace(scope, 'interactions', JSON.stringify({ version: 1, interactions: list }))
      .catch(() => {});
  }

  private emit(): void {
    const pending = this.listPending();
    for (const listener of this.listeners) {
      listener(pending);
    }
  }
}

/**
 * Build standard missing-data acquisition options with real device/snapshot/background checks.
 */
export function buildMissingDataScanOptions(caps: DeviceCapabilityContext): InteractionOption[] {
  return [
    {
      id: 'connected_game',
      label: caps.isBusyFarming
        ? tai('ai.rt.ask.useConnectedQueued', '使用已连接游戏（排队等待「{{label}}」完成）', {
            label: caps.activeFarmingLabel ?? tai('ai.rt.ask.currentFarming', '当前刷本'),
          })
        : tai('ai.rt.ask.useConnectedScan', '使用已连接游戏扫描'),
      description: caps.hasConnectedGame
        ? tai('ai.rt.ask.connectedDeviceDesc', '设备：{{device}}（仅读取，不消耗体力或点击强化）', {
            device:
              caps.connectedDeviceLabel ?? tai('ai.rt.ask.currentConnectedInstance', '当前连接实例'),
          })
        : undefined,
      disabled: !caps.hasConnectedGame,
      disabledReason: !caps.hasConnectedGame
        ? tai('ai.rt.ask.noConnectedGame', '当前没有已连接的游戏实例')
        : undefined,
      recommended: caps.hasConnectedGame && !caps.isBusyFarming,
    },
    {
      id: 'background_instance',
      label: tai('ai.rt.ask.bgInstanceLabel', '在可用后台实例启动 FGO 并扫描'),
      description: caps.supportsBackgroundInstance
        ? tai('ai.rt.ask.bgInstanceDesc', '在后台可用实例读取所需页面，不抢占前台窗口')
        : undefined,
      disabled: !caps.supportsBackgroundInstance,
      disabledReason: !caps.supportsBackgroundInstance
        ? (caps.backgroundUnavailableReason ??
          tai(
            'ai.rt.ask.bgUnsupported',
            '当前平台暂不支持无界面后台启动 FGO，可改用前台连接或手填导入',
          ))
        : undefined,
    },
    {
      id: 'manual_or_import',
      label: tai('ai.rt.ask.manualOrImportLabel', '导入或手填数据'),
      description: tai(
        'ai.rt.ask.manualOrImportDesc',
        '手动填入当前技能等级/素材库存，或导入兼容 Chaldea 档案',
      ),
      recommended: !caps.hasConnectedGame,
    },
    {
      id: 'use_last_snapshot',
      label: tai('ai.rt.ask.lastSnapshotLabel', '使用上次快照'),
      description: caps.hasPreviousSnapshot
        ? tai('ai.rt.ask.lastSnapshotDesc', '上次快照时间：{{time}}', {
            time: caps.previousSnapshotTime ?? tai('ai.rt.ask.savedFallback', '已保存'),
          })
        : undefined,
      disabled: !caps.hasPreviousSnapshot,
      disabledReason: !caps.hasPreviousSnapshot
        ? tai('ai.rt.ask.noSnapshot', '当前档案尚无可用历史快照')
        : undefined,
    },
    {
      id: 'public_total_only',
      label: tai('ai.rt.ask.publicTotalLabel', '仅看公开总需求'),
      description: tai(
        'ai.rt.ask.publicTotalDesc',
        '不读取个人账号，仅根据 Chaldea 资料展示总消耗与建议',
      ),
    },
  ];
}

export function registerInteractionTools(
  registry: HostToolRegistry,
  deps: {
    interactionManager: HostInteractionManager;
    getDeviceCapabilities?: (scope: ProfileScope) => DeviceCapabilityContext;
  },
): void {
  const getCaps: (scope: ProfileScope) => DeviceCapabilityContext =
    deps.getDeviceCapabilities ??
    (() => ({
      hasConnectedGame: false,
      supportsBackgroundInstance: false,
      backgroundUnavailableReason: tai('ai.rt.ask.noBgDetected', '未检测到可用后台游戏实例'),
      hasPreviousSnapshot: false,
    }));

  registry.register({
    name: 'user.ask',
    label: tai('ai.rt.ask.toolAskLabel', '向玩家询问选择或补充信息'),
    description:
      'Present a host-rendered interactive choice card (single/multi select, optional free-text, skip) when missing data or player preference is needed. Releases the model turn until player responds.',
    effect: 'local_compute',
    allowedScopes: ['chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        selectionMode: { type: 'string', enum: ['single', 'multi'] },
        allowFreeText: { type: 'boolean' },
        allowSkip: { type: 'boolean' },
        missingFields: { type: 'array', items: { type: 'string' } },
        publicAnswerSummary: { type: 'string' },
        originalPrompt: { type: 'string' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              description: { type: 'string' },
              recommended: { type: 'boolean' },
            },
            required: ['id', 'label'],
          },
        },
      },
      required: ['title', 'description'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const caps = getCaps(ctx.scope);
      const rawOptions = Array.isArray(params.options)
        ? (params.options as InteractionOption[])
        : buildMissingDataScanOptions(caps);
      const interaction = deps.interactionManager.createInteraction({
        kind: 'ask',
        scope: ctx.scope,
        title: String(params.title),
        description: String(params.description),
        selectionMode: params.selectionMode === 'multi' ? 'multi' : 'single',
        allowFreeText: Boolean(params.allowFreeText ?? true),
        allowSkip: params.allowSkip !== false,
        missingFields: Array.isArray(params.missingFields) ? params.missingFields.map(String) : undefined,
        options: rawOptions,
        sessionId: ctx.sourceSessionId,
        jobId: ctx.taskId,
        targetDeviceLabel: caps.connectedDeviceLabel,
        targetProfileLabel: `${ctx.scope.profileId} (${ctx.scope.region})`,
        resumeContext: {
          originalPrompt: String(params.originalPrompt ?? params.title),
          missingFields: Array.isArray(params.missingFields) ? params.missingFields.map(String) : undefined,
          publicAnswerSummary: params.publicAnswerSummary ? String(params.publicAnswerSummary) : undefined,
        },
      });
      return {
        status: 'incomplete',
        summary: tai('ai.rt.ask.cardShownSummary', '已向玩家展示选择卡片「{{title}}」，等待答复后继续原步骤', {
          title: interaction.title,
        }),
        data: {
          interactionPending: true,
          interaction,
        },
      };
    },
  });

  registry.register({
    name: 'permission.request',
    label: tai('ai.rt.ask.toolPermLabel', '请求宿主登记的操作授权'),
    description:
      'Request explicit host-rendered player approval for a registered host action (scan_account, write_plan, save_draft, schedule_reminder, resume_game_job). Model text can never self-approve.',
    effect: 'local_compute',
    allowedScopes: ['chat'],
    serial: true,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['scan_account', 'write_plan', 'save_draft', 'schedule_reminder', 'resume_game_job'],
        },
        title: { type: 'string' },
        description: { type: 'string' },
        missingFields: { type: 'array', items: { type: 'string' } },
        estimatedPages: { type: 'array', items: { type: 'string' } },
        publicAnswerSummary: { type: 'string' },
        originalPrompt: { type: 'string' },
      },
      required: ['action', 'title', 'description'],
      additionalProperties: false,
    },
    execute: (params, ctx): StructuredToolOutput => {
      const action = String(params.action) as NonNullable<PendingUserInteraction['registeredAction']>;
      if (!REGISTERED_PERMISSION_ACTIONS.has(action)) {
        return {
          status: 'denied',
          summary: tai('ai.rt.ask.unregisteredAction', '拒绝未登记的操作请求：{{action}}', { action }),
          failureReason: `UNREGISTERED_PERMISSION_ACTION:${action}`,
        };
      }
      const caps = getCaps(ctx.scope);
      const isScan = action === 'scan_account';
      const options = isScan
        ? buildMissingDataScanOptions(caps)
        : [
            { id: 'approve_once', label: tai('ai.rt.ask.approveOnce', '确认本次操作'), recommended: true },
            { id: 'reject', label: tai('ai.rt.ask.cancel', '取消') },
          ];
      const groups = isScan
        ? [
            {
              groupId: 'scan_scope',
              label: tai('ai.rt.ask.scanScopeGroup', '扫描范围'),
              selectionMode: 'single' as const,
              options: [
                { id: 'missing_only', label: tai('ai.rt.ask.scanMissingOnly', '仅补缺项'), recommended: true },
                { id: 'all_servants_items', label: tai('ai.rt.ask.scanAllServantsItems', '全部从者及技能与道具') },
                { id: 'custom_ce_boards', label: tai('ai.rt.ask.scanCustomCeBoards', '自选礼装、职阶星图、冠位星图') },
              ],
            },
            {
              groupId: 'data_destination',
              label: tai('ai.rt.ask.dataDestGroup', '数据去向'),
              selectionMode: 'single' as const,
              options: [
                { id: 'local_only', label: tai('ai.rt.ask.dataDestLocalOnly', '仅本地计算'), recommended: true },
                {
                  id: 'allow_summary_to_model',
                  label: tai('ai.rt.ask.dataDestAllowModel', '允许将所选摘要发给当前模型'),
                },
              ],
            },
          ]
        : undefined;

      const interaction = deps.interactionManager.createInteraction({
        kind: 'permission',
        scope: ctx.scope,
        registeredAction: action,
        title: String(params.title),
        description: String(params.description),
        missingFields: Array.isArray(params.missingFields) ? params.missingFields.map(String) : undefined,
        estimatedPages: Array.isArray(params.estimatedPages) ? params.estimatedPages.map(String) : undefined,
        options,
        groups,
        scopeSummary: tai('ai.rt.ask.scopeSummary', '档案：{{profileId}} · 区服：{{region}}', {
          profileId: ctx.scope.profileId,
          region: ctx.scope.region,
        }),
        targetDeviceLabel: caps.connectedDeviceLabel ?? tai('ai.rt.ask.noConnectedDevice', '未连接游戏设备'),
        targetProfileLabel: `${ctx.scope.profileId} (${ctx.scope.region})`,
        dataDestination: 'local_only',
        riskNotice: isScan
          ? tai(
              'ai.rt.ask.riskNoticeScan',
              '受控只读扫描（MaaFramework 工作流，不使用固定坐标），遇登录/验证/账号不符/消费界面立即暂停。聊天不因此获得任意点击权限。',
            )
          : tai(
              'ai.rt.ask.riskNoticeOnce',
              '该操作仅本次单次生效，可在完成后撤销配置（不会影响已发生的游戏行为）。',
            ),
        sessionId: ctx.sourceSessionId,
        jobId: ctx.taskId,
        resumeContext: {
          originalPrompt: String(params.originalPrompt ?? params.title),
          missingFields: Array.isArray(params.missingFields) ? params.missingFields.map(String) : undefined,
          publicAnswerSummary: params.publicAnswerSummary ? String(params.publicAnswerSummary) : undefined,
        },
      });

      return {
        status: 'incomplete',
        summary: tai('ai.rt.ask.permCardShownSummary', '已生成宿主授权请求卡「{{title}}」（待玩家确认）', {
          title: interaction.title,
        }),
        data: {
          interactionPending: true,
          interaction,
        },
      };
    },
  });
}
