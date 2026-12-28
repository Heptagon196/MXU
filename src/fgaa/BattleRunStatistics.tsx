import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, Sparkles } from 'lucide-react';
import catalog from '@/i18n/locales/fgaa-materials.json';
import { useAppStore } from '@/stores/appStore';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import { useBattleStore } from './battleStore';
import { useShellNavigationStore } from './shellNavigationStore';
import { sharedIncidentRecorder } from './ai/aiHostBridge';
import { sanitizeIncidentText } from './ai/incidentRecorder';
import type { RuntimeRun } from './runtimeEvents';
import { pickLocalizedLookup, type LocalizedLookupEntry } from './supportNames';
import { RunBreakdownFlameBar } from './telemetry/RunBreakdownFlameBar';

const materials = catalog as Record<string, LocalizedLookupEntry>;
const numeric = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function formatBattleDurationMs(value: unknown): string | null {
  if (!numeric(value)) return null;
  const seconds = Math.floor(value / 1000);
  return `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export interface BattleRunReviewContext {
  configName?: string | null;
  taskId?: string | null;
  runId?: string | null;
  mode?: string | null;
  status?: string | null;
  reason?: string | null;
  stage?: string | null;
  failureMessage?: string | null;
  questId?: number | null;
  phase?: number | null;
  completedRuns: number;
  failedRuns: number;
  refills?: number;
  ceDrops?: number;
  averageTimeMs?: number | null;
  totalTimeMs?: number | null;
  minTurns?: number | null;
  maxTurns?: number | null;
  averageTurns?: number | null;
  materials?: Array<{ id: string; name: string; count: number }>;
  incidentCode?: string | null;
  incidentStep?: string | null;
}

export function extractBattleRunReviewContext(params: {
  battle: Record<string, unknown>;
  run?: RuntimeRun | null;
  configName?: string | null;
  incident?: { firstAnomalyCode?: string | null; firstAnomalyStep?: string | null } | null;
  language?: string;
}): BattleRunReviewContext {
  const { battle, run, incident, language = 'zh-CN' } = params;
  const completedRuns = numeric(battle.runs) ? battle.runs : 0;
  const failedRuns = numeric(battle.withdraws)
    ? battle.withdraws
    : numeric(battle.failedRuns)
      ? battle.failedRuns
      : 0;
  const sampled = completedRuns > 0;

  const rawConfigName =
    (typeof params.configName === 'string' && params.configName.trim()) ||
    (typeof battle.configName === 'string' && battle.configName.trim()) ||
    (typeof battle.battleName === 'string' && battle.battleName.trim()) ||
    (typeof run?.details?.configName === 'string' && run.details.configName.trim()) ||
    (typeof run?.taskId === 'string' && run.taskId.trim()) ||
    null;

  const lastMessageCode =
    run && run.messages.length > 0 && typeof run.messages[run.messages.length - 1]?.payload?.code === 'string'
      ? String(run.messages[run.messages.length - 1].payload.code)
      : null;

  const stage =
    (typeof incident?.firstAnomalyStep === 'string' && incident.firstAnomalyStep.trim()) ||
    (typeof run?.details?.stage === 'string' && run.details.stage.trim()) ||
    (typeof battle.stage === 'string' && battle.stage.trim()) ||
    lastMessageCode ||
    null;

  const reason =
    (typeof run?.reason === 'string' && run.reason.trim()) ||
    (typeof battle.reason === 'string' && battle.reason.trim()) ||
    null;

  const failureMessage =
    typeof run?.details?.message === 'string' && run.details.message.trim()
      ? run.details.message.trim()
      : null;

  const questIdRaw =
    typeof run?.details?.questId === 'number'
      ? run.details.questId
      : typeof battle.questId === 'number'
        ? battle.questId
        : null;
  const phaseRaw =
    typeof run?.details?.phase === 'number'
      ? run.details.phase
      : typeof battle.phase === 'number'
        ? battle.phase
        : null;

  const drops: Array<{ id: string; name: string; count: number }> =
    battle.materials && typeof battle.materials === 'object' && !Array.isArray(battle.materials)
      ? Object.entries(battle.materials as Record<string, unknown>)
          .filter(([, amount]) => numeric(amount) && amount > 0)
          .map(([id, amount]) => ({
            id,
            name: pickLocalizedLookup(materials[id], language, id),
            count: amount as number,
          }))
      : [];

  return {
    configName: rawConfigName,
    taskId: run?.taskId ?? null,
    runId: run?.runId ?? null,
    mode: run?.mode ?? null,
    status: run?.status ?? null,
    reason,
    stage,
    failureMessage,
    questId: questIdRaw,
    phase: phaseRaw,
    completedRuns,
    failedRuns,
    refills: numeric(battle.refills) ? battle.refills : 0,
    ceDrops: numeric(battle.ceDrops) ? battle.ceDrops : 0,
    averageTimeMs: sampled && numeric(battle.averageTimeMs) ? battle.averageTimeMs : null,
    totalTimeMs: numeric(battle.totalTimeMs) ? battle.totalTimeMs : null,
    minTurns:
      sampled && numeric(battle.minTurns) && battle.minTurns !== 2147483647
        ? battle.minTurns
        : null,
    maxTurns: sampled && numeric(battle.maxTurns) ? battle.maxTurns : null,
    averageTurns: sampled && numeric(battle.averageTurns) ? battle.averageTurns : null,
    materials: drops,
    incidentCode: incident?.firstAnomalyCode ?? null,
    incidentStep: incident?.firstAnomalyStep ?? null,
  };
}

function scrubField(value: string | null | undefined, maxLen = 240): string | null {
  if (!value) return null;
  const cleaned = sanitizeIncidentText(value).replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function buildBattleFailureReviewPrompt(ctx: BattleRunReviewContext): string {
  const configLabel = scrubField(ctx.configName ?? ctx.taskId, 120) ?? '未命名配置';
  const avgDuration = formatBattleDurationMs(ctx.averageTimeMs) ?? '—';
  const totalDuration = formatBattleDurationMs(ctx.totalTimeMs);
  const reasonText = scrubField(ctx.reason, 120);
  const stageText = scrubField(ctx.stage, 120);
  const incidentCodeText = scrubField(ctx.incidentCode, 80);
  const failureDetail = scrubField(ctx.failureMessage, 320);

  const lines: string[] = [
    `请帮我复盘本次周回运行的翻车/异常原因（配置：${configLabel}）：`,
    `- 运行概况：完成 ${ctx.completedRuns} 场，失败/撤退 ${ctx.failedRuns} 场${ctx.refills ? `，补充体力 ${ctx.refills} 次` : ''}，平均耗时 ${avgDuration}${totalDuration ? `（总耗时 ${totalDuration}）` : ''}`,
  ];

  if (ctx.averageTurns !== null && ctx.averageTurns !== undefined) {
    const turnRange =
      ctx.minTurns !== null &&
      ctx.minTurns !== undefined &&
      ctx.maxTurns !== null &&
      ctx.maxTurns !== undefined
        ? `（最短 ${ctx.minTurns}T / 最长 ${ctx.maxTurns}T）`
        : '';
    lines.push(`- 回合统计：平均 ${ctx.averageTurns} 回合${turnRange}`);
  }

  if (ctx.questId) {
    lines.push(`- 关联关卡：questId=${ctx.questId}${ctx.phase ? ` / phase=${ctx.phase}` : ''}`);
  }

  const anomalyParts: string[] = [];
  if (ctx.status) anomalyParts.push(`状态=${ctx.status}`);
  if (reasonText) anomalyParts.push(`原因=${reasonText}`);
  if (stageText) anomalyParts.push(`阶段=${stageText}`);
  if (incidentCodeText) anomalyParts.push(`首次异常码=${incidentCodeText}`);
  if (anomalyParts.length > 0) {
    lines.push(`- 异常与阶段：${anomalyParts.join('，')}`);
  }

  if (failureDetail) {
    lines.push(`- 脱敏异常信息：${failureDetail}`);
  }

  lines.push(
    '请调用 battle.traceDiff 与 runs.review 工具对比模拟预期和实际运行记录，定位分歧发生的波次/回合或识别环节（如 NP 缺口、伤害波动、助战/发牌或换人时机），并给出具体的调轴或编队改进方案。',
  );

  return lines.join('\n');
}

export function buildSyncDropsToPlanPrompt(ctx: BattleRunReviewContext): string {
  const configLabel = scrubField(ctx.configName ?? ctx.taskId, 120) ?? '当前周回配置';
  const avgDuration = formatBattleDurationMs(ctx.averageTimeMs) ?? '—';
  const materialSummary =
    ctx.materials && ctx.materials.length > 0
      ? ctx.materials
          .slice(0, 10)
          .map((m) => `${scrubField(m.name, 40) ?? m.id}(#${m.id}) ×${m.count}`)
          .join('、')
      : '暂无明细素材掉落记录';

  const lines: string[] = [
    `请把本次周回统计与掉落同步对账到我的活跃长期养成计划（配置：${configLabel}）：`,
    `- 完成场次：${ctx.completedRuns} 场${ctx.failedRuns > 0 ? `（撤退/失败 ${ctx.failedRuns} 场）` : ''}，补充体力 ${ctx.refills ?? 0} 次，礼装掉落 ${ctx.ceDrops ?? 0} 张，平均耗时 ${avgDuration}`,
  ];

  if (ctx.questId) {
    lines.push(`- 关联关卡：questId=${ctx.questId}${ctx.phase ? ` / phase=${ctx.phase}` : ''}`);
  }

  lines.push(`- 本次统计掉落：${materialSummary}`);
  lines.push(
    '请先调用 runs.review 汇总最新周回与掉落对账（避免重复扣减账号快照前的掉落），再结合 plans.list / plans.read 调用 plans.recalculate 重算剩余素材缺口、预计剩余场次与天数。',
  );

  return lines.join('\n');
}

export function BattleRunStatistics({
  value,
  run: runProp,
  configName: configNameProp,
}: {
  value: unknown;
  run?: RuntimeRun | null;
  configName?: string | null;
}) {
  const { t, i18n } = useTranslation('fgaa');
  const activeInstanceId = useAppStore((state) => state.activeInstanceId);
  const storeRun = useFgaaRuntimeStore((state) => {
    const runs = activeInstanceId ? state.instances[activeInstanceId] : undefined;
    if (!runs || runs.length === 0) return undefined;
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      if (runs[i].details?.battle === value) return runs[i];
    }
    return runs[runs.length - 1];
  });
  const battleEntries = useBattleStore((state) => state.library.entries);

  const activeRun = runProp ?? storeRun ?? null;
  const resolvedConfigName = useMemo(() => {
    if (configNameProp && configNameProp.trim()) return configNameProp.trim();
    const taskId = activeRun?.taskId;
    if (!taskId) return null;
    const matched = battleEntries.find(
      (entry) => entry.id === taskId || entry.data.name === taskId,
    );
    const matchedName = typeof matched?.data.name === 'string' ? matched.data.name.trim() : '';
    return matchedName || taskId;
  }, [activeRun?.taskId, battleEntries, configNameProp]);

  const matchedIncident = useMemo(() => {
    if (!activeRun?.runId) return null;
    return (
      sharedIncidentRecorder
        .listIncidents()
        .find((inc) => inc.runId === activeRun.runId) ?? null
    );
  }, [activeRun?.runId]);

  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const battle = value as Record<string, unknown>;
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 });
  const unavailable = t('runtime.statistics.unavailable');
  const count = (val: unknown) => (numeric(val) ? number.format(val) : unavailable);
  const duration = (val: unknown) => formatBattleDurationMs(val) ?? unavailable;
  // Also tolerate older hosts that sent upstream's initial sentinel for zero runs.
  const sampled = numeric(battle.runs) && battle.runs > 0;
  const rows = [
    ['runs', count(battle.runs)],
    ['refills', count(battle.refills)],
    ['ceDrops', count(battle.ceDrops)],
    ['withdraws', count(battle.withdraws)],
    ['totalTime', duration(battle.totalTimeMs)],
    ['averageTime', sampled ? duration(battle.averageTimeMs) : unavailable],
    ['minTurns', sampled && battle.minTurns !== 2147483647 ? count(battle.minTurns) : unavailable],
    ['maxTurns', sampled ? count(battle.maxTurns) : unavailable],
    ['averageTurns', sampled ? count(battle.averageTurns) : unavailable],
  ];
  const drops =
    battle.materials && typeof battle.materials === 'object' && !Array.isArray(battle.materials)
      ? Object.entries(battle.materials).filter(([, val]) => numeric(val))
      : [];

  const reviewCtx = extractBattleRunReviewContext({
    battle,
    run: activeRun,
    configName: resolvedConfigName,
    incident: matchedIncident,
    language: i18n.language,
  });

  const hasAnomaly =
    reviewCtx.failedRuns > 0 ||
    activeRun?.status === 'failed' ||
    activeRun?.status === 'attention' ||
    Boolean(matchedIncident?.isFault);

  const handleReviewFailure = () => {
    const prompt = buildBattleFailureReviewPrompt(reviewCtx);
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };

  const handleSyncToPlan = () => {
    const prompt = buildSyncDropsToPlanPrompt(reviewCtx);
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };

  return (
    <div className="mt-1.5 space-y-2" data-testid="fgaa-battle-run-statistics">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <details className="min-w-0 flex-1">
          <summary className="cursor-pointer text-text-secondary">
            {t('runtime.statistics.title')}
          </summary>
          <div className="mt-2 max-h-56 overflow-auto rounded-lg border border-border bg-bg-primary p-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-5">
              {rows.map(([key, val]) => (
                <div key={key} className="min-w-0">
                  <dt className="text-xs text-text-secondary">{t(`runtime.statistics.${key}`)}</dt>
                  <dd className="break-words tabular-nums text-text-primary">{val}</dd>
                </div>
              ))}
            </dl>
            <h3 className="mt-3 text-xs text-text-secondary">{t('runtime.statistics.materials')}</h3>
            {drops.length ? (
              <dl className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                {drops.map(([id, amount]) => (
                  <div key={id} className="flex min-w-0 justify-between gap-2">
                    <dt className="break-words">
                      {pickLocalizedLookup(materials[id], i18n.language, id)}
                    </dt>
                    <dd className="shrink-0 tabular-nums">{count(amount)}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="mt-1 text-text-secondary">{t('runtime.statistics.noMaterials')}</p>
            )}
          </div>
        </details>
      </div>

      <RunBreakdownFlameBar
        planId={activeRun?.taskId ?? resolvedConfigName}
        questId={reviewCtx.questId ? String(reviewCtx.questId) : null}
      />

      <div
        role="group"
        aria-label={t('automationAiLoop.statsActionsAria')}
        className="flex flex-wrap items-center gap-2"
      >
        <button
          type="button"
          data-testid="fgaa-stats-ai-review-btn"
          onClick={handleReviewFailure}
          className={`inline-flex min-h-[40px] sm:min-h-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
            hasAnomaly
              ? 'border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20'
              : 'border border-border bg-bg-primary text-text-primary hover:bg-bg-hover hover:border-accent/50'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0" />
          <span>{t('automationAiLoop.reviewFailureBtn')}</span>
        </button>

        <button
          type="button"
          data-testid="fgaa-stats-ai-sync-plan-btn"
          onClick={handleSyncToPlan}
          className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1.5 rounded-lg accent-action px-2.5 py-1.5 text-xs font-medium transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <RefreshCw className="h-3.5 w-3.5 shrink-0" />
          <span>{t('automationAiLoop.syncToPlanBtn')}</span>
        </button>
      </div>
    </div>
  );
}
