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
  const { t } = useTranslation('fgaa');
  const clsMap: Record<LongTaskStatus, string> = {
    queued: 'text-text-secondary',
    running: 'text-accent',
    pausing: 'text-amber-600 dark:text-amber-400',
    awaiting_confirmation: 'text-amber-600 dark:text-amber-400',
    waiting_network: 'text-amber-600 dark:text-amber-400',
    paused: 'text-amber-600 dark:text-amber-400',
    completed: 'text-emerald-600 dark:text-emerald-400',
    failed: 'text-error',
    cancelled: 'text-text-secondary',
  };
  return (
    <span
      role={status === 'failed' ? 'alert' : 'status'}
      className={`inline-flex items-center gap-1 text-xs font-medium ${clsMap[status]}`}
    >
      {(status === 'running' || status === 'pausing') && (
        <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" />
      )}
      {status === 'completed' && <CheckCircle2 className="h-3.5 w-3.5" />}
      {status === 'failed' && <XCircle className="h-3.5 w-3.5" />}
      {(status === 'paused' || status === 'awaiting_confirmation' || status === 'waiting_network') && (
        <PauseCircle className="h-3.5 w-3.5" />
      )}
      {status === 'cancelled' && <AlertTriangle className="h-3.5 w-3.5" />}
      <span>{t(`ai.progress.status.${status}`)}</span>
    </span>
  );
}

/**
 * Renders structured stage payload visualizations (damage bars, scan position, tuning curve, etc.)
 * with text summaries so results never rely on color alone.
 */
function StageVisualView({ stage }: { stage: SkillStageState }) {
  const { t } = useTranslation('fgaa');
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
      <div className="mt-2 space-y-1.5" aria-label={t('ai.progress.waveBarsAria')}>
        {bars.map((bar) => {
          const pct = bar.targetHp > 0 ? Math.min(130, Math.round((bar.minDamage / bar.targetHp) * 100)) : 100;
          return (
            <div key={bar.wave} className="text-xs">
              <div className="flex justify-between text-text-secondary">
                <span>
                  {t('ai.progress.waveRow', {
                    wave: bar.wave,
                    hp: bar.targetHp.toLocaleString(),
                    np: bar.npAfterBuffs,
                  })}
                </span>
                <span className={bar.passed ? 'text-emerald-600 dark:text-emerald-400' : 'text-error'}>
                  {bar.minDamage.toLocaleString()} (
                  {bar.passed ? t('ai.progress.passed') : t('ai.progress.insufficient')})
                </span>
              </div>
              <div
                role="progressbar"
                aria-valuenow={Math.min(100, pct)}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-1.5 w-full rounded-full bg-bg-tertiary overflow-hidden mt-0.5"
              >
                <div
                  className={`h-full ${bar.passed ? 'bg-emerald-500' : 'bg-error'}`}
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
          <span>{t('ai.progress.verifiedCount', { count: payload.verifiedCount })}</span>
          {typeof payload.pendingReviewCount === 'number' && (
            <span>{t('ai.progress.pendingReviewCount', { count: payload.pendingReviewCount })}</span>
          )}
          {pos !== null && <span>{t('ai.progress.listPosition', { pct: pos })}</span>}
        </div>
        {pos !== null && (
          <div
            role="progressbar"
            aria-valuenow={Math.max(0, Math.min(100, pos))}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-1.5 w-full rounded-full bg-bg-tertiary overflow-hidden"
          >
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
          {t('ai.progress.tuningSummary', {
            count: best?.evaluated ?? pts.length,
            label: best?.label ?? '-',
            score: best?.bestScore ?? '-',
          })}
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
            <span className="font-medium text-text-primary">{ev.stage}</span>: {ev.result}
          </li>
        ))}
      </ol>
    );
  }

  return null;
}

const TERMINAL_CARD_STATUSES: ReadonlySet<LongTaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

const TERMINAL_STAGE_STEP_IDS = new Set(['complete', 'done', 'cancelled', 'error', 'overflow_paused']);

/**
 * Normalizes stage ordering & statuses for display so terminal stages (e.g. "完成")
 * never render ahead of discovery/skill stages, and finished cards never show stuck spinners.
 */
export function normalizeProgressStagesForDisplay(
  card: SkillProgressCardModel,
): SkillStageState[] {
  const isCardTerminal = TERMINAL_CARD_STATUSES.has(card.status);
  const doneTitle = card.stages.length > 1 ? '完成' : '';
  const nonTerminal: SkillStageState[] = [];
  const terminal: SkillStageState[] = [];

  for (const stage of card.stages) {
    const resolvedStatus: LongTaskStatus =
      isCardTerminal && (stage.status === 'running' || stage.status === 'pausing')
        ? card.status
        : stage.status;
    const normalized: SkillStageState =
      resolvedStatus === stage.status ? stage : { ...stage, status: resolvedStatus };
    const isTerminalStage =
      TERMINAL_STAGE_STEP_IDS.has(stage.stepId) ||
      (doneTitle !== '' && stage.stepId === 'plan' && stage.title === doneTitle);
    if (isTerminalStage) {
      terminal.push(normalized);
    } else {
      nonTerminal.push(normalized);
    }
  }

  return [...nonTerminal, ...terminal];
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

  const displayStages = normalizeProgressStagesForDisplay(card);
  const activeStage =
    displayStages.find((s) => s.stepId === card.activeStepId) ??
    displayStages[displayStages.length - 1];
  const externalStage = displayStages.find(isExternalSkillStage);
  const externalBadgeLabel = t('ugc.skills.externalBadge');

  return (
    <section
      aria-label={t('ai.progress.cardAria', { title: card.title })}
      className="rounded-xl border border-border bg-bg-secondary p-3 text-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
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
              className="shrink-0 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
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
              className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-primary px-2 py-0.5 text-xs text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Square className="h-3 w-3" />
              <span>{t('ai.progress.stop')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Stage breadcrumb */}
      {displayStages.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-text-secondary">
          {displayStages.map((stage, idx) => (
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
          {card.errorMessage ? (
            <p role="alert" className="text-error">
              {card.errorMessage}
            </p>
          ) : (
            <p>{card.finalSummary ?? activeStage?.summary}</p>
          )}
          {activeStage &&
            typeof activeStage.completed === 'number' &&
            typeof activeStage.total === 'number' &&
            activeStage.total > 0 && (
              <div className="mt-1">
                <span>
                  {t('ai.progress.completedOf', {
                    done: activeStage.completed,
                    total: activeStage.total,
                    unit: activeStage.unit ?? '',
                  }).trim()}
                </span>
                <div
                  role="progressbar"
                  aria-valuenow={Math.min(100, Math.round((activeStage.completed / activeStage.total) * 100))}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="mt-0.5 h-1.5 w-full rounded-full bg-bg-tertiary overflow-hidden"
                >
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
          {displayStages.map((stage) => (
            <div key={stage.stepId} className="rounded-lg bg-bg-primary/60 p-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-text-primary">
                  <span>{stage.title}</span>
                  {isExternalSkillStage(stage) && (
                    <span
                      title={getExternalSourceLabel(stage) ?? externalBadgeLabel}
                      className="rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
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
                <details
                  data-testid="skill-progress-tech-details"
                  className="mt-1.5 rounded-md border border-border/60 bg-bg-secondary/60 px-2 py-1 text-[11px] text-text-secondary"
                >
                  <summary className="cursor-pointer select-none font-medium text-text-muted hover:text-text-primary">
                    {t('ai.progress.techDetails')}
                  </summary>
                  <p className="mt-1 font-mono text-[10px] text-text-muted break-all">
                    {t('ai.progress.artifactRefs', { refs: stage.artifactRefs.join(', ') })}
                  </p>
                </details>
              )}
              <StageVisualView stage={stage} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
