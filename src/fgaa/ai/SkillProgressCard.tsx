import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Square, CheckCircle2, AlertTriangle, Loader2, XCircle, PauseCircle } from 'lucide-react';
import type { LongTaskStatus, SkillProgressCardModel, SkillStageState } from './types';

function isExternalSkillStage(stage: SkillStageState): boolean {
  if (stage.visualPayload?.skillOrigin === 'external') return true;
  return stage.skillId.startsWith('ext.') || stage.skillId.startsWith('ext:');
}

function getExternalSourceLabel(stage: SkillStageState): string | undefined {
  return typeof stage.visualPayload?.skillSourceLabel === 'string'
    ? stage.visualPayload.skillSourceLabel
    : undefined;
}

function StatusBadge({ status }: { status: LongTaskStatus }) {
  const map: Record<LongTaskStatus, { label: string; cls: string }> = {
    queued: { label: '排队中', cls: 'text-text-secondary' },
    running: { label: '运行中', cls: 'text-accent' },
    pausing: { label: '正在暂停', cls: 'text-amber-500' },
    awaiting_confirmation: { label: '待确认', cls: 'text-amber-500' },
    waiting_network: { label: '等待网络', cls: 'text-amber-500' },
    paused: { label: '已暂停', cls: 'text-amber-500' },
    completed: { label: '已完成', cls: 'text-emerald-500' },
    failed: { label: '失败', cls: 'text-red-500' },
    cancelled: { label: '已取消', cls: 'text-text-secondary' },
  };
  const info = map[status];
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${info.cls}`}>
      {(status === 'running' || status === 'pausing') && (
        <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />
      )}
      {status === 'completed' && <CheckCircle2 className="h-3.5 w-3.5" />}
      {status === 'failed' && <XCircle className="h-3.5 w-3.5" />}
      {(status === 'paused' || status === 'awaiting_confirmation' || status === 'waiting_network') && (
        <PauseCircle className="h-3.5 w-3.5" />
      )}
      {status === 'cancelled' && <AlertTriangle className="h-3.5 w-3.5" />}
      <span>{info.label}</span>
    </span>
  );
}

/**
 * Renders structured stage payload visualizations (damage bars, scan position, tuning curve, etc.)
 * with text summaries so results never rely on color alone.
 */
function StageVisualView({ stage }: { stage: SkillStageState }) {
  const payload = stage.visualPayload;
  if (!payload) return null;

  // Verify battle wave damage bars
  if (Array.isArray(payload.waveBars)) {
    const bars = payload.waveBars as Array<{
      wave: number;
      targetHp: number;
      minDamage: number;
      npAfterBuffs: number;
      passed: boolean;
    }>;
    return (
      <div className="mt-2 space-y-1.5" aria-label="逐波伤害与 NP 对照">
        {bars.map((bar) => {
          const pct = bar.targetHp > 0 ? Math.min(130, Math.round((bar.minDamage / bar.targetHp) * 100)) : 100;
          return (
            <div key={bar.wave} className="text-xs">
              <div className="flex justify-between text-text-secondary">
                <span>
                  第 {bar.wave} 波 · 目标 {bar.targetHp.toLocaleString()} HP · NP {bar.npAfterBuffs}%
                </span>
                <span className={bar.passed ? 'text-emerald-500' : 'text-red-500'}>
                  {bar.minDamage.toLocaleString()} ({bar.passed ? '通过' : '不足'})
                </span>
              </div>
              <div className="h-1.5 w-full rounded bg-bg-tertiary overflow-hidden mt-0.5">
                <div
                  className={`h-full ${bar.passed ? 'bg-emerald-500' : 'bg-red-500'}`}
                  style={{ width: `${Math.min(100, pct)}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  // Scan progress bar (position separated from verified count)
  if (typeof payload.verifiedCount === 'number') {
    const pos = typeof stage.estimatedPosition === 'number' ? Math.round(stage.estimatedPosition * 100) : null;
    return (
      <div className="mt-2 space-y-1 text-xs text-text-secondary">
        <div className="flex flex-wrap gap-3">
          <span>已核对 {payload.verifiedCount} 项</span>
          {typeof payload.pendingReviewCount === 'number' && (
            <span>待确认 {payload.pendingReviewCount} 项</span>
          )}
          {pos !== null && <span>列表位置约 {pos}%</span>}
        </div>
        {pos !== null && (
          <div className="h-1.5 w-full rounded bg-bg-tertiary overflow-hidden">
            <div className="h-full bg-accent" style={{ width: `${Math.max(0, Math.min(100, pos))}%` }} />
          </div>
        )}
      </div>
    );
  }

  // Optimization curve summary (step-best value)
  if (Array.isArray(payload.tuningPoints)) {
    const pts = payload.tuningPoints as Array<{ evaluated: number; bestScore: number; label: string }>;
    const best = pts[pts.length - 1];
    return (
      <div className="mt-2 text-xs text-text-secondary">
        <span>
          已评估 {best?.evaluated ?? pts.length} 组候选 · 迄今最优：{best?.label ?? '-'} ({best?.bestScore ?? '-'})
        </span>
      </div>
    );
  }

  // Recovery timeline events
  if (Array.isArray(payload.recoveryEvents)) {
    const events = payload.recoveryEvents as Array<{ id: string; stage: string; result: string }>;
    return (
      <ol className="mt-2 space-y-1 text-xs text-text-secondary list-decimal pl-4">
        {events.map((ev) => (
          <li key={ev.id}>
            <span className="font-medium text-text-primary">{ev.stage}</span>：{ev.result}
          </li>
        ))}
      </ol>
    );
  }

  return null;
}

export function SkillProgressCard({
  card,
  onStop,
}: {
  card: SkillProgressCardModel;
  onStop?: (taskId: string) => void;
}) {
  const { t } = useTranslation('fgaa');
  const [expanded, setExpanded] = useState(card.expanded);
  const isActive =
    card.status === 'running' || card.status === 'queued' || card.status === 'paused';

  const activeStage =
    card.stages.find((s) => s.stepId === card.activeStepId) ??
    card.stages[card.stages.length - 1];
  const externalStage = card.stages.find(isExternalSkillStage);
  const externalBadgeLabel = t('ugc.skills.externalBadge', { defaultValue: '外部' });

  return (
    <section
      aria-label={`任务进度卡：${card.title}`}
      className="rounded-lg border border-border bg-bg-secondary p-3 text-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          {expanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-text-secondary" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-text-secondary" />
          )}
          <span className="truncate font-medium text-text-primary">{card.title}</span>
          {externalStage && (
            <span
              title={getExternalSourceLabel(externalStage) ?? externalBadgeLabel}
              className="shrink-0 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
            >
              {externalBadgeLabel}
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-2">
          <StatusBadge status={card.status} />
          {isActive && onStop && (
            <button
              type="button"
              onClick={() => onStop(card.taskId)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs hover:bg-bg-tertiary"
            >
              <Square className="h-3 w-3" />
              <span>停止</span>
            </button>
          )}
        </div>
      </div>

      {/* Stage breadcrumb */}
      {card.stages.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-text-secondary">
          {card.stages.map((stage, idx) => (
            <span key={stage.stepId} className="inline-flex items-center gap-1">
              {idx > 0 && <span>→</span>}
              <span
                className={
                  stage.stepId === card.activeStepId
                    ? 'font-medium text-text-primary'
                    : undefined
                }
              >
                {stage.title}
              </span>
            </span>
          ))}
        </div>
      )}

      {/* Compact active / final summary */}
      {!expanded && (activeStage || card.finalSummary || card.errorMessage) && (
        <div className="mt-2 text-xs text-text-secondary">
          <p>{card.errorMessage ?? card.finalSummary ?? activeStage?.summary}</p>
          {activeStage &&
            typeof activeStage.completed === 'number' &&
            typeof activeStage.total === 'number' &&
            activeStage.total > 0 && (
              <div className="mt-1">
                <span>
                  已完成 {activeStage.completed} / {activeStage.total} {activeStage.unit ?? ''}
                </span>
                <div className="mt-0.5 h-1.5 w-full rounded bg-bg-tertiary overflow-hidden">
                  <div
                    className="h-full bg-accent"
                    style={{
                      width: `${Math.min(100, Math.round((activeStage.completed / activeStage.total) * 100))}%`,
                    }}
                  />
                </div>
              </div>
            )}
          {activeStage && <StageVisualView stage={activeStage} />}
        </div>
      )}

      {/* Expanded full stage details */}
      {expanded && (
        <div className="mt-2.5 space-y-2 border-t border-border pt-2">
          {card.stages.map((stage) => (
            <div key={stage.stepId} className="rounded bg-bg-primary/60 p-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
                  <span>{stage.title}</span>
                  {isExternalSkillStage(stage) && (
                    <span
                      title={getExternalSourceLabel(stage) ?? externalBadgeLabel}
                      className="rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                    >
                      {externalBadgeLabel}
                    </span>
                  )}
                </span>
                <StatusBadge status={stage.status} />
              </div>
              {stage.summary && (
                <p className="mt-1 text-xs text-text-secondary whitespace-pre-wrap">{stage.summary}</p>
              )}
              {stage.artifactRefs.length > 0 && (
                <p className="mt-1 text-[11px] text-text-secondary">
                  产物引用：{stage.artifactRefs.join(', ')}
                </p>
              )}
              <StageVisualView stage={stage} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
