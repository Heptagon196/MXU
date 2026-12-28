import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Check,
  GitBranch,
  Layers,
  Shield,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { formButtonClass } from '@/components/FormControls';
import { ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import type { ConditionalInstruction } from './conditionalBattle';
import { formatInstructionReadable } from './conditionalBattleEditor';
import type { GuardPatchCandidate, GuardPatchDiffEntry } from './stress/types';

export interface BranchSynthReviewModalProps {
  open: boolean;
  candidates: GuardPatchCandidate[];
  zIndexClass?: string;
  onApplyCandidate: (candidate: GuardPatchCandidate) => void;
  onClose: () => void;
}

function formatRatePercent(rate: number): string {
  const clamped = Number.isFinite(rate) ? Math.max(0, Math.min(1, rate)) : 0;
  return `${(clamped * 100).toFixed(1)}%`;
}

function isConditionalInstruction(value: unknown): value is ConditionalInstruction {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function diffOpBadgeClass(op: GuardPatchDiffEntry['op']): string {
  if (op === 'add') {
    return 'bg-success/12 text-success border-success/30';
  }
  if (op === 'remove') {
    return 'bg-error/10 text-error border-error/30';
  }
  return 'bg-warning/10 text-warning border-warning/30';
}

function diffOpSymbol(op: GuardPatchDiffEntry['op']): string {
  if (op === 'add') return '+';
  if (op === 'remove') return '-';
  return '~';
}

export function BranchSynthReviewModal({
  open,
  candidates,
  zIndexClass = 'z-[1320]',
  onApplyCandidate,
  onClose,
}: BranchSynthReviewModalProps) {
  const { t } = useTranslation('fgaa');
  const visibleCandidates = candidates.slice(0, 3);

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={t('stressTest.modal.title')}
      zIndexClass={zIndexClass}
      mobileVariant="sheet"
      panelClassName="max-w-3xl"
      data-testid="branch-synth-review-modal"
    >
      {/* Header */}
      <ModalHeader
        icon={<GitBranch size={16} aria-hidden="true" />}
        title={t('stressTest.modal.title')}
        subtitle={t('stressTest.modal.subtitle', { count: visibleCandidates.length })}
        onClose={onClose}
        closeLabel={t('stressTest.modal.close')}
      />

      {/* Scrollable Candidate Cards */}
      <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-3">
        {visibleCandidates.length === 0 ? (
          <div
            role="status"
            className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-bg-primary/60 p-8 text-center"
          >
            <Sparkles size={22} className="text-text-muted" aria-hidden="true" />
            <p className="text-xs text-text-secondary">{t('stressTest.synth.noCandidates')}</p>
          </div>
        ) : (
          visibleCandidates.map((candidate, idx) => {
            const isSimOnly = !candidate.execSafe || candidate.capabilityTier === 'sim_only';
            const tierBadgeClass =
              candidate.capabilityTier === 'P0' && candidate.execSafe
                ? 'border-success/30 bg-success/12 text-success'
                : candidate.capabilityTier === 'P1' && candidate.execSafe
                  ? 'border-warning/30 bg-warning/10 text-warning'
                  : 'border-error/30 bg-error/10 text-error';

            return (
              <article
                key={candidate.id}
                data-testid={`synth-candidate-card-${idx}`}
                className="rounded-2xl border border-border bg-bg-primary/70 p-3.5 sm:p-4 space-y-3"
              >
                {/* Badges Row */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center rounded-full bg-bg-tertiary px-2.5 py-0.5 font-mono text-[11px] font-semibold text-text-secondary">
                      {t('stressTest.modal.rank', { rank: idx + 1 })}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-accent/12 px-2.5 py-0.5 text-[11px] font-medium text-accent">
                      <Layers size={11} aria-hidden="true" />
                      {t(`stressTest.modal.templates.${candidate.templateKind}`, {
                        defaultValue: candidate.templateKind,
                      })}
                    </span>
                    <span
                      data-testid={`synth-candidate-tier-${idx}`}
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${tierBadgeClass}`}
                    >
                      {candidate.capabilityTier === 'P0' && candidate.execSafe ? (
                        <ShieldCheck size={12} aria-hidden="true" />
                      ) : candidate.capabilityTier === 'P1' && candidate.execSafe ? (
                        <Shield size={12} aria-hidden="true" />
                      ) : (
                        <AlertTriangle size={12} aria-hidden="true" />
                      )}
                      {t(`stressTest.modal.tiers.${candidate.capabilityTier}`, {
                        defaultValue: candidate.capabilityTier,
                      })}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono tabular-nums text-[11px] text-text-muted">
                    {t('stressTest.modal.addedSteps', { count: candidate.addedSteps })}
                  </span>
                </div>

                {/* Title & Rationale */}
                <div className="min-w-0 space-y-1">
                  <h3 className="text-sm font-semibold text-text-primary break-words">
                    {candidate.title}
                  </h3>
                  <p className="text-xs leading-relaxed text-text-secondary break-words">
                    {candidate.rationale}
                  </p>
                </div>

                {/* Before -> After Metrics */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-xl border border-border/80 bg-bg-secondary px-3 py-2">
                    <div className="text-[11px] text-text-muted">
                      {t('stressTest.kpi.simPassRate')}
                    </div>
                    <div className="mt-0.5 font-mono tabular-nums text-xs font-semibold text-text-primary">
                      {t('stressTest.modal.passRateDelta', {
                        before: formatRatePercent(candidate.beforeSimPassRate),
                        after: formatRatePercent(candidate.afterSimPassRate),
                      })}
                    </div>
                  </div>
                  <div className="rounded-xl border border-border/80 bg-bg-secondary px-3 py-2">
                    <div className="text-[11px] text-text-muted">
                      {t('stressTest.kpi.execSafePassRate')}
                    </div>
                    <div className="mt-0.5 font-mono tabular-nums text-xs font-semibold text-text-primary">
                      {t('stressTest.modal.execSafeDelta', {
                        before: formatRatePercent(candidate.beforeExecSafePassRate),
                        after: formatRatePercent(candidate.afterExecSafePassRate),
                      })}
                    </div>
                  </div>
                </div>

                {/* Sim-only Warning */}
                {isSimOnly && (
                  <div
                    role="note"
                    className="flex items-start gap-2 rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
                  >
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 break-words">
                      {t('stressTest.modal.simOnlyWarning')}
                    </span>
                  </div>
                )}

                {/* Readable Diff Entries */}
                <div className="rounded-xl border border-border/80 bg-bg-secondary/70 p-2.5 space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                    {t('stressTest.modal.diffTitle')}
                  </div>
                  {candidate.diffEntries.length === 0 ? (
                    <p className="text-xs text-text-muted">{t('stressTest.modal.noDiffEntries')}</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {candidate.diffEntries.map((entry, entryIdx) => {
                        const readableAfter = isConditionalInstruction(entry.after)
                          ? formatInstructionReadable(entry.after, { t })
                          : null;
                        return (
                          <li
                            key={`${candidate.id}:diff:${entryIdx}`}
                            className="flex items-start gap-2 rounded-lg border border-border/60 bg-bg-primary/80 px-2.5 py-1.5 text-xs"
                          >
                            <span
                              className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[11px] font-bold ${diffOpBadgeClass(entry.op)}`}
                              aria-hidden="true"
                            >
                              {diffOpSymbol(entry.op)}
                            </span>
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="rounded bg-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] font-semibold text-text-secondary">
                                  {t('stressTest.pareto.waveTurn', {
                                    wave: entry.wave,
                                    turn: entry.turn,
                                  })}
                                </span>
                                <span className="text-text-primary break-words">
                                  {entry.summary}
                                </span>
                              </div>
                              {readableAfter && (
                                <div className="font-mono text-[11px] text-text-secondary break-words">
                                  {readableAfter}
                                </div>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                {/* Apply CTA */}
                <div className="flex justify-end">
                  <button
                    type="button"
                    data-testid={`synth-apply-candidate-${idx}`}
                    onClick={() => onApplyCandidate(candidate)}
                    className={
                      idx === 0
                        ? 'inline-flex min-h-[40px] sm:min-h-[34px] items-center justify-center gap-1.5 rounded-xl accent-action px-4 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
                        : `${formButtonClass} min-h-[40px] sm:min-h-[34px] rounded-xl px-4 py-1.5 text-xs`
                    }
                  >
                    <Check size={14} aria-hidden="true" />
                    <span>{t('stressTest.modal.applyDraft')}</span>
                  </button>
                </div>
              </article>
            );
          })
        )}
      </div>

      {/* Footer */}
      <ModalFooter>
        <button
          type="button"
          onClick={onClose}
          className={`${formButtonClass} min-h-[40px] sm:min-h-[34px] rounded-xl px-4 py-1.5 text-xs`}
        >
          {t('stressTest.modal.cancel')}
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
