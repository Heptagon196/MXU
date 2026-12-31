import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, Sparkles, X } from 'lucide-react';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import type { RuntimeRun } from '../runtimeEvents';
import { getSharedAiRuntime, sharedPlanStore } from './aiHostBridge';
import type { BattleRunLogRecord } from './dailyAutomationManager';
import { sanitizeIncidentText } from './incidentRecorder';
import type { LongTermPlanRecord } from './longTermPlanner';
import type { ProfileScope } from './types';

export interface PostRunRecordSummary {
  runId: string;
  settledAt?: string | null;
  questKey?: string | null;
  configName?: string | null;
  completedRuns: number;
  failedRuns?: number;
  refills?: number;
  averageTimeMs?: number | null;
  drops: Record<string, number>;
}

export interface PostRunRecalcSuggestion {
  latestRunId: string;
  runRecordCount: number;
  totalCompletedRuns: number;
  totalDropCount: number;
  topDrops: Array<{ itemId: string; count: number }>;
  primaryPlanId: string;
  primaryPlanTitle: string;
  activePlanCount: number;
  activePlanTitles: string[];
  latestSettledAt: string | null;
  /** Natural player-facing summary shown in the visible chat bubble (no raw tool IDs). */
  displayText: string;
  /** Structured tool-execution instructions delivered via hidden system/context payload. */
  prompt: string;
}

const DISMISS_KEY_PREFIX = 'fgaa:post-run-recalc-dismissed:';

export function getPostRunRecalcDismissKey(scope: ProfileScope): string {
  return `${DISMISS_KEY_PREFIX}${scope.profileId}:${scope.region}`;
}

export function readDismissedRunId(
  scope: ProfileScope,
  storage?: Pick<Storage, 'getItem'> | null,
): string | null {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!target) return null;
    const raw = target.getItem(getPostRunRecalcDismissKey(scope));
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function writeDismissedRunId(
  scope: ProfileScope,
  runId: string,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  if (!runId.trim()) return;
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!target) return;
    target.setItem(getPostRunRecalcDismissKey(scope), runId.trim());
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

const FINISHED_STATUSES = new Set(['completed', 'stopped', 'attention', 'failed']);

export function extractPostRunSummariesFromRuntimeRuns(
  runtimeRuns: readonly RuntimeRun[],
  scope: ProfileScope,
): PostRunRecordSummary[] {
  const summaries: PostRunRecordSummary[] = [];
  for (const run of runtimeRuns) {
    if (!FINISHED_STATUSES.has(run.status)) continue;
    const battle =
      run.details?.battle &&
      typeof run.details.battle === 'object' &&
      !Array.isArray(run.details.battle)
        ? (run.details.battle as Record<string, unknown>)
        : null;
    if (!battle) continue;
    const completedRuns =
      typeof battle.runs === 'number' && Number.isFinite(battle.runs) && battle.runs > 0
        ? battle.runs
        : 0;
    if (completedRuns <= 0) continue;

    const drops: Record<string, number> = {};
    if (
      battle.materials &&
      typeof battle.materials === 'object' &&
      !Array.isArray(battle.materials)
    ) {
      for (const [itemId, qty] of Object.entries(battle.materials as Record<string, unknown>)) {
        if (typeof qty === 'number' && Number.isFinite(qty) && qty > 0) {
          drops[itemId] = qty;
        }
      }
    }

    const questId = typeof run.details?.questId === 'number' ? run.details.questId : 0;
    const phase = typeof run.details?.phase === 'number' ? run.details.phase : 1;
    const questKey =
      questId > 0 ? `${scope.region}/${questId}/${phase}` : null;
    const settledAt = run.messages[run.messages.length - 1]?.time ?? null;

    summaries.push({
      runId: run.runId,
      settledAt,
      questKey,
      configName: run.taskId ?? null,
      completedRuns,
      failedRuns:
        typeof battle.withdraws === 'number' && Number.isFinite(battle.withdraws)
          ? battle.withdraws
          : 0,
      refills:
        typeof battle.refills === 'number' && Number.isFinite(battle.refills) ? battle.refills : 0,
      averageTimeMs:
        typeof battle.averageTimeMs === 'number' && Number.isFinite(battle.averageTimeMs)
          ? battle.averageTimeMs
          : null,
      drops,
    });
  }
  return summaries;
}

export function extractPostRunSummariesFromBattleLogs(
  logs: readonly BattleRunLogRecord[],
  scope: ProfileScope,
): PostRunRecordSummary[] {
  return logs
    .filter((log) => log.profileId === scope.profileId && log.region === scope.region)
    .map((log) => ({
      runId: log.battleInstanceId,
      settledAt: log.settledAt,
      questKey: log.questKey,
      configName: log.draftId,
      completedRuns: 1,
      failedRuns: log.stopReason === 'error' ? 1 : 0,
      refills: log.applesUsed,
      averageTimeMs: log.durationMs,
      drops: { ...log.drops },
    }));
}

export function mergePostRunSummaries(
  ...sources: Array<readonly PostRunRecordSummary[]>
): PostRunRecordSummary[] {
  const byRunId = new Map<string, PostRunRecordSummary>();
  for (const list of sources) {
    for (const item of list) {
      const id = item.runId?.trim();
      if (!id || !Number.isFinite(item.completedRuns) || item.completedRuns <= 0) continue;
      const existing = byRunId.get(id);
      if (!existing) {
        byRunId.set(id, {
          ...item,
          runId: id,
          drops: { ...item.drops },
        });
      } else {
        // Keep the richer record when the same runId appears in multiple local stores.
        const existingDrops = Object.keys(existing.drops).length;
        const incomingDrops = Object.keys(item.drops).length;
        byRunId.set(id, {
          ...existing,
          settledAt: item.settledAt || existing.settledAt,
          questKey: item.questKey || existing.questKey,
          configName: item.configName || existing.configName,
          completedRuns: Math.max(existing.completedRuns, item.completedRuns),
          failedRuns: Math.max(existing.failedRuns ?? 0, item.failedRuns ?? 0),
          refills: Math.max(existing.refills ?? 0, item.refills ?? 0),
          averageTimeMs: item.averageTimeMs ?? existing.averageTimeMs ?? null,
          drops: incomingDrops >= existingDrops ? { ...item.drops } : existing.drops,
        });
      }
    }
  }
  return [...byRunId.values()];
}

export function buildPostRunRecalcSuggestion(params: {
  scope: ProfileScope;
  runs: readonly PostRunRecordSummary[];
  activePlans: readonly LongTermPlanRecord[];
  dismissedRunId?: string | null;
  maxDropsInSummary?: number;
}): PostRunRecalcSuggestion | null {
  const scopedActivePlans = params.activePlans.filter(
    (plan) =>
      plan.status === 'active' &&
      plan.profileId === params.scope.profileId &&
      plan.region === params.scope.region,
  );
  if (scopedActivePlans.length === 0) return null;

  const deduped = mergePostRunSummaries(params.runs);
  if (deduped.length === 0) return null;

  const indexed = deduped.map((item, order) => ({
    item,
    order,
    ts: item.settledAt ? Date.parse(item.settledAt) : Number.NaN,
  }));

  indexed.sort((a, b) => {
    const aValid = Number.isFinite(a.ts);
    const bValid = Number.isFinite(b.ts);
    if (aValid && bValid && a.ts !== b.ts) return a.ts - b.ts;
    return a.order - b.order;
  });

  const sortedRuns = indexed.map((x) => x.item);
  const latestRun = sortedRuns[sortedRuns.length - 1];
  const dismissed = params.dismissedRunId?.trim() || null;

  if (dismissed && latestRun.runId === dismissed) {
    return null;
  }

  let candidateRuns = sortedRuns;
  if (dismissed) {
    const dismissedIdx = sortedRuns.findIndex((r) => r.runId === dismissed);
    if (dismissedIdx >= 0) {
      candidateRuns = sortedRuns.slice(dismissedIdx + 1);
    }
  }
  if (candidateRuns.length === 0) return null;

  const mergedDrops: Record<string, number> = {};
  let totalCompletedRuns = 0;
  let totalDropCount = 0;
  const questKeys = new Set<string>();

  for (const run of candidateRuns) {
    totalCompletedRuns += run.completedRuns;
    if (run.questKey) questKeys.add(run.questKey);
    for (const [itemId, qty] of Object.entries(run.drops ?? {})) {
      if (typeof qty === 'number' && Number.isFinite(qty) && qty > 0) {
        mergedDrops[itemId] = (mergedDrops[itemId] ?? 0) + qty;
        totalDropCount += qty;
      }
    }
  }

  if (totalCompletedRuns <= 0) return null;

  const maxDrops = Math.max(1, params.maxDropsInSummary ?? 6);
  const topDrops = Object.entries(mergedDrops)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxDrops)
    .map(([itemId, count]) => ({ itemId, count }));

  const primaryPlan = scopedActivePlans[0];
  const activePlanTitles = scopedActivePlans.map((p) => p.title);
  const safePlanList = activePlanTitles
    .slice(0, 3)
    .map((title) => `「${sanitizeIncidentText(title)}」`)
    .join('、');
  const dropsText =
    topDrops.length > 0
      ? topDrops.map((d) => `#${d.itemId} ×${d.count}`).join('、')
      : '暂无明细素材掉落（仅场次统计）';
  const questHint =
    questKeys.size > 0 ? `，涉及关卡 ${[...questKeys].slice(0, 3).join('、')}` : '';

  const displayText =
    totalDropCount > 0
      ? `按最近 ${totalCompletedRuns} 场掉落校准养成计划 ${safePlanList}`
      : `按最近 ${totalCompletedRuns} 场周回校准养成计划 ${safePlanList}`;

  const prompt = [
    `检测到我近期新增了 ${totalCompletedRuns} 场周回结算（${params.scope.region}${questHint}），请帮我对账掉落并校准活跃养成计划 ${safePlanList}：`,
    `- 最新周回记录数：${candidateRuns.length} 条（最新 runId：${sanitizeIncidentText(latestRun.runId)}）`,
    `- 近期累计掉落摘要：${dropsText}`,
    `- 关联主计划：${sanitizeIncidentText(primaryPlan.title)}（planId=${primaryPlan.planId}）`,
    '请先调用 runs.review 对账账号快照之后的新增掉落（避免重复扣减），再调用 plans.recalculate 重算剩余素材缺口、预计剩余场次与完成天数，并告知下一步建议。',
  ].join('\n');

  return {
    latestRunId: latestRun.runId,
    runRecordCount: candidateRuns.length,
    totalCompletedRuns,
    totalDropCount,
    topDrops,
    primaryPlanId: primaryPlan.planId,
    primaryPlanTitle: primaryPlan.title,
    activePlanCount: scopedActivePlans.length,
    activePlanTitles,
    latestSettledAt: latestRun.settledAt ?? null,
    displayText,
    prompt,
  };
}

export interface PostRunRecalcBannerProps {
  scope: ProfileScope;
  activePlans?: readonly LongTermPlanRecord[];
  activeInstanceId?: string | null;
  busy?: boolean;
  onTriggerPrompt: (prompt: string, options?: { displayText?: string }) => void;
}

export function PostRunRecalcBanner({
  scope,
  activePlans,
  activeInstanceId,
  busy = false,
  onTriggerPrompt,
}: PostRunRecalcBannerProps) {
  const { t } = useTranslation('fgaa');
  const runtimeInstances = useFgaaRuntimeStore((state) => state.instances);
  const [dismissedRunId, setDismissedRunId] = useState<string | null>(() =>
    readDismissedRunId(scope),
  );

  useEffect(() => {
    setDismissedRunId(readDismissedRunId(scope));
  }, [scope.profileId, scope.region]);

  const suggestion = useMemo(() => {
    const resolvedPlans =
      activePlans && activePlans.some((p) => p.status === 'active')
        ? activePlans
        : sharedPlanStore.list(scope, 'active');

    const dailyManager = getSharedAiRuntime().dailyManager as ReturnType<
      typeof getSharedAiRuntime
    >['dailyManager'] & {
      listRuns?: (targetScope: ProfileScope) => BattleRunLogRecord[];
    };

    const managerLogSummaries =
      typeof dailyManager.listRuns === 'function'
        ? extractPostRunSummariesFromBattleLogs(dailyManager.listRuns(scope), scope)
        : [];

    const relevantInstanceIds = activeInstanceId
      ? [activeInstanceId]
      : scope.profileId && runtimeInstances[scope.profileId]
        ? [scope.profileId]
        : Object.keys(runtimeInstances);

    const runtimeRuns: RuntimeRun[] = relevantInstanceIds.flatMap(
      (id) => runtimeInstances[id] ?? [],
    );
    const runtimeSummaries = extractPostRunSummariesFromRuntimeRuns(runtimeRuns, scope);

    let combinedRuns = mergePostRunSummaries(managerLogSummaries, runtimeSummaries);

    if (combinedRuns.length === 0) {
      const review = dailyManager.reviewRuns({ scope });
      if (review.totalRuns > 0) {
        const dropFingerprint = Object.entries(review.totalDrops)
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([k, v]) => `${k}:${v}`)
          .join(',');
        combinedRuns = [
          {
            runId: `daily_review_${review.totalRuns}_${dropFingerprint || 'nodrops'}`,
            completedRuns: review.totalRuns,
            averageTimeMs: review.avgDurationMs,
            drops: review.totalDrops,
          },
        ];
      }
    }

    return buildPostRunRecalcSuggestion({
      scope,
      runs: combinedRuns,
      activePlans: resolvedPlans,
      dismissedRunId,
    });
  }, [activeInstanceId, activePlans, dismissedRunId, runtimeInstances, scope]);

  if (!suggestion) return null;

  const extraPlansText =
    suggestion.activePlanCount > 1
      ? t('automationAiLoop.recalcBannerExtraPlans', {
          count: suggestion.activePlanCount - 1,
        })
      : '';

  const descText =
    suggestion.totalDropCount > 0
      ? t('automationAiLoop.recalcBannerDescWithDrops', {
          runs: suggestion.totalCompletedRuns,
          drops: suggestion.totalDropCount,
          plan: suggestion.primaryPlanTitle,
          extra: extraPlansText,
        })
      : t('automationAiLoop.recalcBannerDescNoDrops', {
          runs: suggestion.totalCompletedRuns,
          plan: suggestion.primaryPlanTitle,
          extra: extraPlansText,
        });

  const handleDismiss = () => {
    writeDismissedRunId(scope, suggestion.latestRunId);
    setDismissedRunId(suggestion.latestRunId);
  };

  const handleRecalculate = () => {
    if (busy) return;
    writeDismissedRunId(scope, suggestion.latestRunId);
    setDismissedRunId(suggestion.latestRunId);
    const bubbleText =
      suggestion.totalDropCount > 0
        ? t('ai.chat.recalcBubbleWithDrops', {
            runs: suggestion.totalCompletedRuns,
            plan: suggestion.primaryPlanTitle,
            extra: extraPlansText,
          })
        : t('ai.chat.recalcBubbleNoDrops', {
            runs: suggestion.totalCompletedRuns,
            plan: suggestion.primaryPlanTitle,
            extra: extraPlansText,
          });
    onTriggerPrompt(suggestion.prompt, { displayText: bubbleText });
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-2 pt-2 sm:px-4 sm:pt-3">
      <div
        role="status"
        aria-label={t('automationAiLoop.recalcBannerAria')}
        data-testid="fgaa-post-run-recalc-banner"
        className="flex flex-col gap-2.5 rounded-2xl border border-accent/35 bg-bg-secondary px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-3.5 sm:py-3"
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
            <RefreshCw className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-xs font-semibold text-text-primary break-words">
              {t('automationAiLoop.recalcBannerTitle')}
            </div>
            <p className="text-[11px] leading-relaxed text-text-secondary break-words">
              {descText}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            data-testid="fgaa-post-run-recalc-action"
            onClick={handleRecalculate}
            className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1.5 rounded-lg accent-action px-3 py-1.5 text-xs font-medium transition-opacity disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0" />
            <span>{t('automationAiLoop.recalcBannerAction')}</span>
          </button>

          <button
            type="button"
            data-testid="fgaa-post-run-recalc-dismiss"
            onClick={handleDismiss}
            className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-3.5 w-3.5 shrink-0" />
            <span>{t('automationAiLoop.recalcBannerDismiss')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
