import { tai } from './aiLocaleText';

export type IncidentEventPhase =
  | 'navigation'
  | 'support'
  | 'formation'
  | 'battle'
  | 'settlement'
  | 'connection'
  | 'recovery';

export type RecoveryAttemptState =
  | 'local_rule'
  | 'ai_suggested'
  | 'host_denied'
  | 'dispatched'
  | 'confirmed'
  | 'unknown_outcome'
  | 'failed';

export interface IncidentTimelineEvent {
  eventId: string; // E01, E02...
  seq: number;
  relativeMs: number;
  timestamp: string;
  phase: IncidentEventPhase;
  actor: 'executor' | 'local_recovery' | 'ai_recovery' | 'host_guard' | 'user';
  actionId: string;
  expected: string;
  observed: string;
  outcome: 'ok' | 'anomaly' | 'recovered' | 'recovery_pending_confirm' | 'stopped' | 'denied' | 'failed' | 'unknown';
  attemptState?: RecoveryAttemptState;
  errorCode?: string;
  frameFingerprint?: string;
  evidenceId?: string;
}

export interface IncidentEvidenceAttachment {
  evidenceId: string;
  label: string;
  filename: string;
  /** Must be true before export is allowed; unverified captures that may contain other apps are blocked. */
  verifiedGameWindowOnly: boolean;
  redactedPixelsApplied: boolean;
  /** Optional text/metadata scrubbed on export. */
  note?: string;
  dataUrlOrPlaceholder: string;
  selectedForExport: boolean;
}

export interface IncidentRecord {
  incidentId: string;
  anonymousReportId: string;
  runId: string;
  platform: 'windows' | 'android' | string;
  connectionMode: string;
  module: IncidentEventPhase;
  region: string;
  questId?: number;
  questPhase?: number;
  enemyHash?: string;
  wave?: number;
  turn?: number;
  appVersion: string;
  maaVersion: string;
  dataVersion: string;
  resourceVersion: string;
  screenSize?: string;
  orientation?: string;
  aiRecoveryEnabled: boolean;
  aiIntervened: boolean;
  /** Preserved permanently even after successful or failed recovery attempts. */
  firstAnomalyCode: string;
  firstAnomalyStep: string;
  lastConfirmedStep: string;
  targetGoalSummary: string;
  progressAtInterrupt: string;
  finalProgress: string;
  recoveryOutcome:
    | 'recovered_local'
    | 'recovered_ai'
    | 'recovery_pending_confirm'
    | 'user_takeover'
    | 'stopped_failed'
    | 'abnormal_exit_unknown'
    | 'normal_stop';
  isFault: boolean;
  createdAt: string;
  updatedAt: string;
  pinned: boolean;
  timeline: IncidentTimelineEvent[];
  attachments: IncidentEvidenceAttachment[];
  reproConfig?: Record<string, unknown>;
  userNotes?: {
    wantedTask?: string;
    expectedBehavior?: string;
    actualBehavior?: string;
    reproFrequency?: string;
    deviceContext?: string;
  };
}

export interface SanitizedExportBundle {
  reportMd: string;
  incidentJson: string;
  timelineJsonl: string;
  evidenceFiles: Record<string, string>;
  reproJson?: string;
  fallbackTextOnly: boolean;
}

export interface RedactionContext {
  extraSecrets?: string[];
  accountNames?: string[];
  friendNames?: string[];
  deviceSerials?: string[];
  privateUrls?: string[];
}

const DEFAULT_SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /Bearer\s+[A-Za-z0-9._\-]{6,}/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { pattern: /\bsk-[A-Za-z0-9_\-]{8,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /[A-Za-z]:\\Users\\[^\\\s"']+/gi, replacement: '[REDACTED_LOCAL_PATH]' },
  { pattern: /\/Users\/[^/\s"']+/g, replacement: '[REDACTED_LOCAL_PATH]' },
  { pattern: /\/data\/user\/\d+\/[^/\s"']+/g, replacement: '[REDACTED_APP_PATH]' },
  { pattern: /\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b/g, replacement: '[REDACTED_ADB_ADDR]' },
  { pattern: /\b(?:adb|serial)[:=]\s*[A-Za-z0-9._:-]+/gi, replacement: '[REDACTED_DEVICE_SERIAL]' },
];

export function sanitizeIncidentText(input: string, ctx?: RedactionContext): string {
  let out = input;
  for (const { pattern, replacement } of DEFAULT_SENSITIVE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  const literalLists: Array<[string[] | undefined, string]> = [
    [ctx?.extraSecrets, '[REDACTED_SECRET]'],
    [ctx?.accountNames, '[REDACTED_ACCOUNT]'],
    [ctx?.friendNames, '[REDACTED_FRIEND]'],
    [ctx?.deviceSerials, '[REDACTED_SERIAL]'],
    [ctx?.privateUrls, '[REDACTED_PRIVATE_URL]'],
  ];
  for (const [list, tag] of literalLists) {
    for (const raw of list ?? []) {
      const trimmed = raw.trim();
      if (trimmed.length >= 3) {
        out = out.split(trimmed).join(tag);
      }
    }
  }
  return out;
}

/**
 * Local task-supervisor incident recorder.
 * Works identically when AI is disabled, unconfigured, or offline.
 * Maintains a 100-event ring buffer during normal runs and freezes first anomaly permanently.
 */
export class IncidentRecorder {
  private readonly ringBufferByRun = new Map<string, IncidentTimelineEvent[]>();
  private readonly incidents = new Map<string, IncidentRecord>();
  private readonly maxRingSize: number;
  private readonly maxRetainedIncidents: number;
  private readonly maxRetentionDays: number;
  private seq = 0;
  private enabled = true;

  constructor(options?: { maxRingSize?: number; maxRetainedIncidents?: number; maxRetentionDays?: number }) {
    this.maxRingSize = options?.maxRingSize ?? 100;
    this.maxRetainedIncidents = options?.maxRetainedIncidents ?? 100;
    this.maxRetentionDays = options?.maxRetentionDays ?? 30;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  recordNormalEvent(
    runId: string,
    event: Omit<IncidentTimelineEvent, 'eventId' | 'seq'>,
  ): void {
    if (!this.enabled) return;
    let buf = this.ringBufferByRun.get(runId);
    if (!buf) {
      buf = [];
      this.ringBufferByRun.set(runId, buf);
    }
    const seq = buf.length > 0 ? buf[buf.length - 1].seq + 1 : 1;
    buf.push({
      ...event,
      seq,
      eventId: `E${String(seq).padStart(2, '0')}`,
    });
    if (buf.length > this.maxRingSize) {
      buf.splice(0, buf.length - this.maxRingSize);
    }
  }

  /**
   * Freeze prior ring buffer + first confirmed anomaly BEFORE any local or AI recovery runs.
   */
  openIncident(params: {
    runId: string;
    platform: string;
    connectionMode: string;
    module: IncidentEventPhase;
    region: string;
    questId?: number;
    questPhase?: number;
    enemyHash?: string;
    wave?: number;
    turn?: number;
    appVersion?: string;
    maaVersion?: string;
    dataVersion?: string;
    resourceVersion?: string;
    screenSize?: string;
    orientation?: string;
    aiRecoveryEnabled: boolean;
    firstAnomalyCode: string;
    firstAnomalyStep: string;
    lastConfirmedStep: string;
    targetGoalSummary: string;
    progressAtInterrupt: string;
    observedDetail: string;
    reproConfig?: Record<string, unknown>;
    nowIso?: string;
  }): IncidentRecord {
    const now = params.nowIso ?? new Date().toISOString();
    const id = `inc_${++this.seq}`;
    const anonId = `FGAA-RPT-${String(this.seq).padStart(4, '0')}`;
    const prior = (this.ringBufferByRun.get(params.runId) ?? []).map((e) => ({ ...e }));

    const nextSeq = prior.length > 0 ? prior[prior.length - 1].seq + 1 : 1;
    const anomalyEvent: IncidentTimelineEvent = {
      eventId: `E${String(nextSeq).padStart(2, '0')}`,
      seq: nextSeq,
      relativeMs: 0,
      timestamp: now,
      phase: params.module,
      actor: 'executor',
      actionId: params.firstAnomalyStep,
      expected: params.lastConfirmedStep,
      observed: params.observedDetail,
      outcome: 'anomaly',
      errorCode: params.firstAnomalyCode,
    };

    const record: IncidentRecord = {
      incidentId: id,
      anonymousReportId: anonId,
      runId: params.runId,
      platform: params.platform,
      connectionMode: params.connectionMode,
      module: params.module,
      region: params.region,
      questId: params.questId,
      questPhase: params.questPhase,
      enemyHash: params.enemyHash,
      wave: params.wave,
      turn: params.turn,
      appVersion: params.appVersion ?? '0.1.0',
      maaVersion: params.maaVersion ?? '6.1.0-rc.1',
      dataVersion: params.dataVersion ?? 'unknown',
      resourceVersion: params.resourceVersion ?? 'unknown',
      screenSize: params.screenSize,
      orientation: params.orientation,
      aiRecoveryEnabled: params.aiRecoveryEnabled,
      aiIntervened: false,
      firstAnomalyCode: params.firstAnomalyCode,
      firstAnomalyStep: params.firstAnomalyStep,
      lastConfirmedStep: params.lastConfirmedStep,
      targetGoalSummary: params.targetGoalSummary,
      progressAtInterrupt: params.progressAtInterrupt,
      finalProgress: params.progressAtInterrupt,
      recoveryOutcome: 'stopped_failed',
      isFault: true,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      timeline: [...prior, anomalyEvent],
      attachments: [],
      reproConfig: params.reproConfig ? structuredClone(params.reproConfig) : undefined,
    };
    this.incidents.set(id, record);
    this.enforceRetention(now);
    return structuredClone(record);
  }

  appendRecoveryAttempt(
    incidentId: string,
    attempt: Omit<IncidentTimelineEvent, 'eventId' | 'seq'>,
  ): IncidentRecord {
    const rec = this.requireIncident(incidentId);
    const nextSeq = rec.timeline.length > 0 ? rec.timeline[rec.timeline.length - 1].seq + 1 : 1;
    rec.timeline.push({
      ...attempt,
      seq: nextSeq,
      eventId: `E${String(nextSeq).padStart(2, '0')}`,
    });
    if (attempt.actor === 'ai_recovery') {
      rec.aiIntervened = true;
    }
    rec.updatedAt = attempt.timestamp;
    // Notice: firstAnomalyCode & firstAnomalyStep are NEVER overwritten!
    return structuredClone(rec);
  }

  finalizeIncident(
    incidentId: string,
    params: {
      recoveryOutcome: IncidentRecord['recoveryOutcome'];
      finalProgress: string;
      note?: string;
      nowIso?: string;
    },
  ): IncidentRecord {
    const rec = this.requireIncident(incidentId);
    rec.recoveryOutcome = params.recoveryOutcome;
    rec.finalProgress = params.finalProgress;
    rec.isFault = params.recoveryOutcome !== 'normal_stop';
    rec.updatedAt = params.nowIso ?? new Date().toISOString();
    if (params.note) {
      this.appendRecoveryAttempt(incidentId, {
        relativeMs: 0,
        timestamp: rec.updatedAt,
        phase: 'recovery',
        actor: params.recoveryOutcome === 'user_takeover' ? 'user' : 'host_guard',
        actionId: 'finalize',
        expected: tai('ai.rt.incident.expectedHandoff', '安全交接或停机'),
        observed: params.note,
        outcome:
          params.recoveryOutcome === 'recovered_local' || params.recoveryOutcome === 'recovered_ai'
            ? 'recovered'
            : params.recoveryOutcome === 'recovery_pending_confirm'
              ? 'recovery_pending_confirm'
              : 'stopped',
      });
    }
    return structuredClone(rec);
  }

  /** Mark unfinished open incidents as abnormal exit after crash/restart without fabricating evidence. */
  markUnfinishedAfterCrash(nowIso = new Date().toISOString()): number {
    let count = 0;
    for (const rec of this.incidents.values()) {
      if (rec.recoveryOutcome === 'stopped_failed' || rec.recoveryOutcome === 'recovery_pending_confirm') {
        const last = rec.timeline[rec.timeline.length - 1];
        if (last?.actionId !== 'finalize' && last?.actionId !== 'crash_detected') {
          rec.recoveryOutcome = 'abnormal_exit_unknown';
          rec.updatedAt = nowIso;
          rec.timeline.push({
            eventId: `E${String(rec.timeline.length + 1).padStart(2, '0')}`,
            seq: rec.timeline.length + 1,
            relativeMs: 0,
            timestamp: nowIso,
            phase: 'connection',
            actor: 'host_guard',
            actionId: 'crash_detected',
            expected: tai('ai.rt.incident.expectedNormalStop', '正常结束'),
            observed: tai(
              'ai.rt.incident.observedCrash',
              '异常退出，结果未知（缺失时间段不补造证据，旧授权已失效）',
            ),
            outcome: 'unknown',
          });
          count += 1;
        }
      }
    }
    return count;
  }

  addAttachment(
    incidentId: string,
    attachment: IncidentEvidenceAttachment,
    diskLowSpace = false,
  ): boolean {
    const rec = this.requireIncident(incidentId);
    // Under low disk space, drop optional attachments silently without blocking execution
    if (diskLowSpace) return false;
    rec.attachments.push(structuredClone(attachment));
    return true;
  }

  setAttachmentSelection(incidentId: string, evidenceId: string, selected: boolean): void {
    const rec = this.requireIncident(incidentId);
    const att = rec.attachments.find((a) => a.evidenceId === evidenceId);
    if (att) att.selectedForExport = selected;
  }

  /**
   * Generate sanitized Markdown + JSON + JSONL + selected evidence files.
   * Blocks unverified non-game screenshots, excludes unchecked attachments, and redacts all secrets/PII.
   */
  exportDiagnosticBundle(
    incidentId: string,
    redaction: RedactionContext,
    simulateRedactionFailure = false,
  ): SanitizedExportBundle {
    const rec = this.requireIncident(incidentId);
    const scrub = (s: string) => sanitizeIncidentText(s, redaction);

    const outcomeLabels: Record<IncidentRecord['recoveryOutcome'], string> = {
      recovered_local: tai('ai.rt.incident.outcomeRecoveredLocal', '本地恢复成功'),
      recovered_ai: tai('ai.rt.incident.outcomeRecoveredAi', 'AI 恢复成功'),
      recovery_pending_confirm: tai('ai.rt.incident.outcomePendingConfirm', '恢复待确认'),
      user_takeover: tai('ai.rt.incident.outcomeUserTakeover', '玩家接管'),
      stopped_failed: tai('ai.rt.incident.outcomeStoppedFailed', '停机待处理'),
      abnormal_exit_unknown: tai('ai.rt.incident.outcomeAbnormalUnknown', '异常退出，结果未知'),
      normal_stop: tai('ai.rt.incident.outcomeNormalStop', '正常结束'),
    };

    const title = tai(
      'ai.rt.incident.reportTitle',
      'FGAA 错误反馈｜{{platform}} · {{module}} · {{code}} · {{outcome}}',
      {
        platform: rec.platform,
        module: rec.module,
        code: scrub(rec.firstAnomalyCode),
        outcome: outcomeLabels[rec.recoveryOutcome],
      },
    );

    const timelineRows = rec.timeline.map(
      (ev) =>
        `| ${ev.eventId} | ${tai('ai.rt.incident.secondsUnit', '{{sec}} 秒', { sec: Math.round(ev.relativeMs / 1000) })} | ${ev.actor} / ${scrub(ev.actionId)} | ${scrub(ev.expected)} | ${scrub(ev.observed)} (${ev.outcome}) |`,
    );

    const includedAttachments = simulateRedactionFailure
      ? []
      : rec.attachments.filter((a) => a.selectedForExport && a.verifiedGameWindowOnly);

    const unknownLabel = tai('ai.rt.incident.unknown', '未知');
    const reportMd = scrub(
      [
        `# ${title}`,
        '',
        tai('ai.rt.incident.secUserNotes', '## 玩家描述'),
        '',
        tai('ai.rt.incident.noteWanted', '- 我想完成的任务：{{value}}', {
          value: rec.userNotes?.wantedTask ?? rec.targetGoalSummary,
        }),
        tai('ai.rt.incident.noteExpected', '- 我预期发生的事情：{{value}}', {
          value: rec.userNotes?.expectedBehavior ?? rec.lastConfirmedStep,
        }),
        tai('ai.rt.incident.noteActual', '- 实际发生的事情：{{value}}', {
          value: rec.userNotes?.actualBehavior ?? rec.firstAnomalyStep,
        }),
        tai('ai.rt.incident.noteRepro', '- 复现步骤与频率：{{value}}', {
          value: rec.userNotes?.reproFrequency ?? unknownLabel,
        }),
        tai(
          'ai.rt.incident.noteContext',
          '- 当时是否切换应用、旋转屏幕、手动操作或更换连接：{{value}}',
          {
            value: rec.userNotes?.deviceContext ?? unknownLabel,
          },
        ),
        '',
        tai('ai.rt.incident.secEnv', '## 环境与任务'),
        '',
        tai('ai.rt.incident.tableHeaderEnv', '| 项目 | 内容 |'),
        '| --- | --- |',
        `| ${tai('ai.rt.incident.rowReportId', '报告编号、错误码')} | ${rec.anonymousReportId} / ${rec.firstAnomalyCode} |`,
        `| ${tai('ai.rt.incident.rowVersions', 'FGAA、MaaFramework、FGA、Chaldea 数据及资源版本')} | ${rec.appVersion} / ${rec.maaVersion} / ${rec.dataVersion} / ${rec.resourceVersion} |`,
        `| ${tai('ai.rt.incident.rowSystem', '系统版本、连接方式、游戏区服、画面尺寸和方向')} | ${rec.platform} / ${rec.connectionMode} / ${rec.region} / ${rec.screenSize ?? unknownLabel} / ${rec.orientation ?? unknownLabel} |`,
        `| ${tai('ai.rt.incident.rowQuest', '关卡 ID、阶段、敌人版本、波次与回合')} | ${rec.questId ?? unknownLabel} / ${rec.questPhase ?? unknownLabel} / ${rec.enemyHash ?? unknownLabel} / W${rec.wave ?? '?'} T${rec.turn ?? '?'} |`,
        `| ${tai('ai.rt.incident.rowProgress', '任务目标、中断时进度、最终进度')} | ${rec.targetGoalSummary} / ${rec.progressAtInterrupt} / ${rec.finalProgress} |`,
        `| ${tai('ai.rt.incident.rowAiRecovery', '智能修复是否开启、是否实际介入')} | ${rec.aiRecoveryEnabled ? tai('ai.rt.incident.enabled', '已开启') : tai('ai.rt.incident.disabled', '未开启')} / ${rec.aiIntervened ? tai('ai.rt.incident.intervened', '已介入') : tai('ai.rt.incident.notIntervened', '未介入')} |`,
        '',
        tai('ai.rt.incident.secTimeline', '## 中断与修复时间线'),
        '',
        tai('ai.rt.incident.tableHeaderTimeline', '| 事件编号 | 相对时间 | 执行者与动作 | 预期结果 | 实际观察与证据 |'),
        '| --- | --- | --- | --- | --- |',
        ...timelineRows,
        '',
        tai('ai.rt.incident.secImpact', '## 影响与分析'),
        '',
        tai(
          'ai.rt.incident.impactFacts',
          '- 已确认事实及对应事件编号：首次异常 {{code}}（最后确认步骤：{{step}}）',
          { code: rec.firstAnomalyCode, step: rec.lastConfirmedStep },
        ),
        tai('ai.rt.incident.impactOutcome', '- 恢复结果：{{outcome}}', {
          outcome: outcomeLabels[rec.recoveryOutcome],
        }),
        tai('ai.rt.incident.impactAttachments', '- 选附的脱敏截图：{{value}}', {
          value:
            includedAttachments.length > 0
              ? includedAttachments.map((a) => a.evidenceId).join(', ')
              : tai('ai.rt.incident.noAttachments', '无（纯文字报告）'),
        }),
      ].join('\n'),
    );

    if (simulateRedactionFailure) {
      return {
        reportMd,
        incidentJson: JSON.stringify({ anonymousReportId: rec.anonymousReportId, fallbackTextOnly: true }),
        timelineJsonl: '',
        evidenceFiles: {},
        fallbackTextOnly: true,
      };
    }

    const sanitizedIncidentJson = scrub(
      JSON.stringify(
        {
          schemaVersion: 1,
          anonymousReportId: rec.anonymousReportId,
          platform: rec.platform,
          connectionMode: rec.connectionMode,
          module: rec.module,
          region: rec.region,
          questId: rec.questId ?? null,
          questPhase: rec.questPhase ?? null,
          enemyHash: rec.enemyHash ?? null,
          appVersion: rec.appVersion,
          maaVersion: rec.maaVersion,
          firstAnomalyCode: rec.firstAnomalyCode,
          firstAnomalyStep: rec.firstAnomalyStep,
          lastConfirmedStep: rec.lastConfirmedStep,
          progressAtInterrupt: rec.progressAtInterrupt,
          finalProgress: rec.finalProgress,
          recoveryOutcome: rec.recoveryOutcome,
          aiRecoveryEnabled: rec.aiRecoveryEnabled,
          aiIntervened: rec.aiIntervened,
        },
        null,
        2,
      ),
    );

    const timelineJsonl = rec.timeline
      .map((ev) =>
        scrub(
          JSON.stringify({
            eventId: ev.eventId,
            relativeMs: ev.relativeMs,
            phase: ev.phase,
            actor: ev.actor,
            actionId: ev.actionId,
            expected: ev.expected,
            observed: ev.observed,
            outcome: ev.outcome,
            attemptState: ev.attemptState,
            errorCode: ev.errorCode,
            evidenceId: ev.evidenceId,
          }),
        ),
      )
      .join('\n');

    const evidenceFiles: Record<string, string> = {};
    for (const att of includedAttachments) {
      const safeName = `evidence/${att.evidenceId}.redacted.txt`;
      evidenceFiles[safeName] = scrub(
        JSON.stringify({
          evidenceId: att.evidenceId,
          label: att.label,
          redactedPixelsApplied: att.redactedPixelsApplied,
          payload: att.dataUrlOrPlaceholder,
        }),
      );
    }

    // Strip any authorization / credential keys from repro.json
    let reproJson: string | undefined;
    if (rec.reproConfig) {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec.reproConfig)) {
        if (/auth|token|secret|key|credential|password/i.test(k)) continue;
        cleaned[k] = v;
      }
      reproJson = scrub(JSON.stringify(cleaned, null, 2));
    }

    return {
      reportMd,
      incidentJson: sanitizedIncidentJson,
      timelineJsonl,
      evidenceFiles,
      reproJson,
      fallbackTextOnly: false,
    };
  }

  getIncident(incidentId: string): IncidentRecord | null {
    const rec = this.incidents.get(incidentId);
    return rec ? structuredClone(rec) : null;
  }

  listIncidents(filter?: { module?: IncidentEventPhase; faultsOnly?: boolean }): IncidentRecord[] {
    return [...this.incidents.values()]
      .filter((r) => {
        if (filter?.module && r.module !== filter.module) return false;
        if (filter?.faultsOnly && !r.isFault) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => structuredClone(r));
  }

  private requireIncident(id: string): IncidentRecord {
    const rec = this.incidents.get(id);
    if (!rec) throw new Error(`INCIDENT_NOT_FOUND: ${id}`);
    return rec;
  }

  private enforceRetention(nowIso: string): void {
    const cutoff = Date.parse(nowIso) - this.maxRetentionDays * 86_400_000;
    const unpinned = [...this.incidents.values()]
      .filter((r) => !r.pinned)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    for (const rec of unpinned) {
      if (Date.parse(rec.createdAt) < cutoff || this.incidents.size > this.maxRetainedIncidents) {
        this.incidents.delete(rec.incidentId);
      }
    }
  }
}
