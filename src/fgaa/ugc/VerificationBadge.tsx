import { useTranslation } from 'react-i18next';
import {
  CheckCircle2,
  Cpu,
  Loader2,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  ShieldX,
} from 'lucide-react';
import { formButtonClass } from '@/components/FormControls';
import type {
  LocalVerificationStatus,
  LocalVerificationVerdict,
  UgcVerificationMeta,
} from './types';

export interface VerificationBadgeProps {
  status: LocalVerificationStatus;
  verification?: UgcVerificationMeta | null;
  verdict?: LocalVerificationVerdict | null;
  /** Compact inline pill for list cards vs full detail verification card. */
  variant?: 'pill' | 'detail';
  verifying?: boolean;
  verifyError?: string | null;
  hasLocalBox?: boolean;
  canVerifyLocally?: boolean;
  onClick?: () => void;
  onVerifyLocal?: (options?: { forceOnCurrentData?: boolean }) => void;
  onVerifyWithBox?: (options?: { forceOnCurrentData?: boolean }) => void;
  testId?: string;
}

function formatRate(rate: number | null | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
  const clamped = Math.max(0, Math.min(1, rate));
  const pct = clamped * 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function resolveStatusVisual(status: LocalVerificationStatus): {
  pillClass: string;
  labelKey: string;
  shortLabelKey: string;
} {
  switch (status) {
    case 'verified':
      return {
        pillClass: 'border-success/30 bg-success/12 text-success',
        labelKey: 'ugc.verification.statusVerified',
        shortLabelKey: 'ugc.verification.shortVerified',
      };
    case 'fits_my_box':
      return {
        pillClass: 'border-accent/35 bg-accent/12 text-[var(--color-accent-text)]',
        labelKey: 'ugc.verification.statusFitsMyBox',
        shortLabelKey: 'ugc.verification.shortFitsMyBox',
      };
    case 'unverified_claim':
      return {
        pillClass: 'border-border bg-bg-tertiary text-text-secondary',
        labelKey: 'ugc.verification.statusUnverifiedClaim',
        shortLabelKey: 'ugc.verification.shortUnverifiedClaim',
      };
    case 'waived_unverified':
      return {
        pillClass: 'border-warning/30 bg-warning/10 text-warning',
        labelKey: 'ugc.verification.statusWaivedUnverified',
        shortLabelKey: 'ugc.verification.shortWaivedUnverified',
      };
    case 'mismatch':
      return {
        pillClass: 'border-error/30 bg-error/10 text-error',
        labelKey: 'ugc.verification.statusMismatch',
        shortLabelKey: 'ugc.verification.shortMismatch',
      };
    case 'stale':
      return {
        pillClass: 'border-warning/30 bg-warning/10 text-warning',
        labelKey: 'ugc.verification.statusStale',
        shortLabelKey: 'ugc.verification.shortStale',
      };
    case 'none':
    default:
      return {
        pillClass: 'border-border bg-bg-tertiary text-text-muted',
        labelKey: 'ugc.verification.statusNone',
        shortLabelKey: 'ugc.verification.statusNone',
      };
  }
}

function StatusIcon({
  status,
  size = 13,
}: {
  status: LocalVerificationStatus;
  size?: number;
}) {
  switch (status) {
    case 'verified':
      return <ShieldCheck size={size} className="shrink-0" aria-hidden="true" />;
    case 'fits_my_box':
      return <CheckCircle2 size={size} className="shrink-0" aria-hidden="true" />;
    case 'unverified_claim':
      return <ShieldQuestion size={size} className="shrink-0" aria-hidden="true" />;
    case 'waived_unverified':
      return <ShieldAlert size={size} className="shrink-0" aria-hidden="true" />;
    case 'mismatch':
      return <ShieldX size={size} className="shrink-0" aria-hidden="true" />;
    case 'stale':
      return <RefreshCw size={size} className="shrink-0" aria-hidden="true" />;
    case 'none':
    default:
      return <Shield size={size} className="shrink-0" aria-hidden="true" />;
  }
}

export function VerificationBadge({
  status,
  verification = null,
  verdict = null,
  variant = 'pill',
  verifying = false,
  verifyError = null,
  hasLocalBox = false,
  canVerifyLocally = true,
  onClick,
  onVerifyLocal,
  onVerifyWithBox,
  testId,
}: VerificationBadgeProps) {
  const { t } = useTranslation('fgaa');
  const visual = resolveStatusVisual(status);
  const proof = verification?.simulationProof ?? null;
  const waiver = verification?.waiver ?? null;
  const telemetry = verification?.telemetrySummary ?? null;

  const claimedRate = verdict?.claimedPassRate ?? proof?.passRate ?? null;
  const actualRate = verdict?.actualPassRate ?? null;
  const boxRate = verdict?.boxPassRate ?? null;

  if (variant === 'pill') {
    if (status === 'none' && !verification) return null;

    const rateText =
      status === 'mismatch' && actualRate !== null
        ? `${formatRate(actualRate)} / ${formatRate(claimedRate)}`
        : status === 'fits_my_box' && boxRate !== null
          ? formatRate(boxRate)
          : actualRate !== null
            ? formatRate(actualRate)
            : claimedRate !== null
              ? formatRate(claimedRate)
              : null;

    const inner = (
      <>
        <StatusIcon status={status} size={12} />
        <span className="truncate">{t(visual.shortLabelKey)}</span>
        {rateText && (
          <span className="font-mono tabular-nums font-semibold">{rateText}</span>
        )}
      </>
    );

    const baseClasses = `inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight transition-colors ${visual.pillClass}`;

    if (onClick) {
      return (
        <button
          type="button"
          data-testid={testId ?? `ugc-verification-pill-${status}`}
          data-verification-status={status}
          onClick={(e) => {
            e.stopPropagation();
            onClick();
          }}
          className={`${baseClasses} min-h-[40px] sm:min-h-0 cursor-pointer hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
        >
          {inner}
        </button>
      );
    }

    return (
      <span
        data-testid={testId ?? `ugc-verification-pill-${status}`}
        data-verification-status={status}
        className={baseClasses}
      >
        {inner}
      </span>
    );
  }

  // Detail card mode
  const classBoardEntries = Object.entries(proof?.assumedRequirements?.classBoardMin ?? {}).filter(
    ([, score]) => typeof score === 'number' && score > 0,
  );
  const grandBoardMin = proof?.assumedRequirements?.grandBoardMin ?? 0;

  return (
    <div
      data-testid={testId ?? 'ugc-verification-detail-card'}
      data-verification-status={status}
      className="rounded-xl border border-border bg-bg-primary/70 p-3.5 space-y-3 text-xs min-w-0"
    >
      {/* Header status row */}
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            data-testid="ugc-verification-detail-status"
            data-verification-status={status}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${visual.pillClass}`}
          >
            <StatusIcon status={status} size={14} />
            <span>{t(visual.labelKey)}</span>
          </span>
        </div>
      </div>

      {/* Mismatch fraud alert */}
      {status === 'mismatch' && (
        <div
          role="alert"
          data-testid="ugc-verification-mismatch-alert"
          className="rounded-lg border border-error/30 bg-error/10 p-2.5 text-error space-y-1"
        >
          <div className="font-semibold flex items-center gap-1.5">
            <ShieldX size={14} className="shrink-0" aria-hidden="true" />
            <span>{t('ugc.verification.mismatchAlertTitle')}</span>
          </div>
          <div className="font-mono tabular-nums text-[11px]">
            {t('ugc.verification.mismatchComparison', {
              claimed: formatRate(claimedRate),
              actual: formatRate(actualRate),
            })}
          </div>
          {verdict && verdict.mismatchReasons.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
              {verdict.mismatchReasons.map((reason, idx) => (
                <li key={idx} className="break-words">
                  {t(`ugc.verification.mismatchReasons.${reason}`, {
                    defaultValue: reason,
                  })}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Stale data alert */}
      {status === 'stale' && (
        <div
          role="status"
          data-testid="ugc-verification-stale-alert"
          className="rounded-lg border border-warning/30 bg-warning/10 p-2.5 text-warning"
        >
          {t('ugc.verification.staleHint')}
        </div>
      )}

      {/* Waiver notice (Option A) */}
      {waiver && !proof && (
        <div
          data-testid="ugc-verification-waiver-box"
          className="rounded-lg border border-warning/30 bg-warning/10 p-2.5 text-warning space-y-1"
        >
          <div className="font-semibold">{t('ugc.verification.waiverTitle')}</div>
          <div>{t('ugc.verification.waiverReasonUnsupported')}</div>
          {waiver.note && (
            <div className="text-text-primary break-words">
              {t('ugc.verification.waiverNoteLabel', { note: waiver.note })}
            </div>
          )}
        </div>
      )}

      {/* Simulation proof KPI tiles */}
      {proof && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div className="rounded-lg border border-border bg-bg-secondary p-2 min-w-0">
            <div className="text-[11px] text-text-secondary truncate">
              {t('ugc.verification.claimedPassRate')}
            </div>
            <div
              data-testid="ugc-verification-claimed-rate"
              className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-text-primary"
            >
              {formatRate(claimedRate)}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-bg-secondary p-2 min-w-0">
            <div className="text-[11px] text-text-secondary truncate">
              {t('ugc.verification.actualPassRate')}
            </div>
            <div
              data-testid="ugc-verification-actual-rate"
              className={`mt-0.5 text-sm font-semibold font-mono tabular-nums ${
                status === 'mismatch'
                  ? 'text-error'
                  : actualRate !== null
                    ? 'text-success'
                    : 'text-text-muted'
              }`}
            >
              {formatRate(actualRate)}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-bg-secondary p-2 min-w-0">
            <div className="text-[11px] text-text-secondary truncate">
              {t('ugc.verification.execSafePassRate')}
            </div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-text-primary">
              {formatRate(verdict?.actualExecSafePassRate ?? proof.execSafePassRate)}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-bg-secondary p-2 min-w-0">
            <div className="text-[11px] text-text-secondary truncate">
              {t('ugc.verification.boxPassRate')}
            </div>
            <div
              data-testid="ugc-verification-box-rate"
              className={`mt-0.5 text-sm font-semibold font-mono tabular-nums ${
                boxRate !== null && boxRate >= 0.95
                  ? 'text-[var(--color-accent-text)]'
                  : 'text-text-muted'
              }`}
            >
              {formatRate(boxRate)}
            </div>
          </div>
        </div>
      )}

      {/* Assumed Requirements */}
      {proof && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-text-secondary font-medium">
            {t('ugc.verification.requirementsTitle')}:
          </span>
          <span
            className={`rounded-full border px-2 py-0.5 ${
              proof.assumedRequirements.usesCritLuck
                ? 'border-warning/30 bg-warning/10 text-warning'
                : 'border-border bg-bg-tertiary text-text-secondary'
            }`}
          >
            {proof.assumedRequirements.usesCritLuck
              ? t('ugc.verification.reqCritLuck')
              : t('ugc.verification.reqNoCritLuck')}
          </span>
          <span className="rounded-full border border-border bg-bg-tertiary px-2 py-0.5 text-text-secondary">
            {proof.assumedRequirements.requiresOrderChange
              ? t('ugc.verification.reqOrderChange')
              : t('ugc.verification.reqNoOrderChange')}
          </span>
          {classBoardEntries.map(([cls, score]) => (
            <span
              key={cls}
              className="rounded-full border border-border bg-bg-tertiary px-2 py-0.5 font-mono tabular-nums text-text-secondary"
            >
              {cls} {t('ugc.verification.reqClassBoard', { score })}
            </span>
          ))}
          {grandBoardMin > 0 && (
            <span className="rounded-full border border-border bg-bg-tertiary px-2 py-0.5 font-mono tabular-nums text-text-secondary">
              {t('ugc.verification.reqGrandBoard', { score: grandBoardMin })}
            </span>
          )}
        </div>
      )}

      {/* Sanitized Telemetry Summary */}
      {telemetry && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-bg-secondary/70 px-2.5 py-2 text-[11px] text-text-secondary">
          <span className="font-medium text-text-primary">
            {t('ugc.verification.telemetryTitle')}
          </span>
          <span className="font-mono tabular-nums">
            {t('ugc.verification.telemetryRuns', { count: telemetry.runsCompleted })}
          </span>
          <span>·</span>
          <span className="font-mono tabular-nums">
            {t('ugc.verification.telemetry3TRate', {
              rate: formatRate(telemetry.actual3TRate),
            })}
          </span>
          <span>·</span>
          <span className="font-mono tabular-nums">
            {t('ugc.verification.telemetryMedianDuration', {
              sec: Math.round(telemetry.medianDurationSec),
            })}
          </span>
          <span>·</span>
          <span className="font-mono tabular-nums">
            {t('ugc.verification.telemetryAvgRefreshes', {
              count: Number(telemetry.avgSupportRefreshes.toFixed(1)),
            })}
          </span>
          <span className="ml-auto rounded bg-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
            {telemetry.server} / {telemetry.deviceClass}
          </span>
        </div>
      )}

      {/* Error state */}
      {verifyError && (
        <div
          role="alert"
          className="rounded-lg border border-error/30 bg-error/10 p-2.5 text-error break-words"
        >
          {t('ugc.verification.verifyError', { message: verifyError })}
        </div>
      )}

      {/* Technical verification details folded by default */}
      {(proof || verification?.chaldeaDataVersion || verification?.capabilityVersion) && (
        <details
          data-testid="ugc-verification-tech-details"
          className="rounded-lg border border-border/70 bg-bg-secondary/60 px-2.5 py-1.5 text-[11px] text-text-secondary"
        >
          <summary className="cursor-pointer select-none font-medium text-text-secondary hover:text-text-primary">
            {t('ugc.verification.detailsToggle')}
          </summary>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono tabular-nums text-[11px] text-text-muted">
            {proof && (
              <span>
                {t('ugc.verification.profileLabel', { profile: proof.profile })}
                {' · '}
                {t('ugc.verification.sampleCount', { count: proof.sampleCount })}
              </span>
            )}
            {verification?.chaldeaDataVersion && (
              <span>
                {t('ugc.verification.dataVersionLabel', {
                  version: verification.chaldeaDataVersion,
                })}
              </span>
            )}
            {verification?.capabilityVersion && (
              <span>
                {t('ugc.verification.capabilityVersionLabel', {
                  version: verification.capabilityVersion,
                })}
              </span>
            )}
          </div>
        </details>
      )}

      {/* Action buttons */}
      {(onVerifyLocal || onVerifyWithBox) && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {onVerifyLocal && (
            <button
              type="button"
              data-testid="ugc-verify-local-btn"
              disabled={verifying || !canVerifyLocally}
              onClick={() =>
                onVerifyLocal({ forceOnCurrentData: status === 'stale' })
              }
              className={`inline-flex min-h-[40px] sm:min-h-[34px] items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 disabled:cursor-not-allowed ${
                status === 'unverified_claim' || status === 'stale'
                  ? 'accent-action border-transparent'
                  : 'border-border bg-bg-secondary text-text-primary hover:bg-bg-hover'
              }`}
            >
              {verifying ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <ShieldCheck size={14} aria-hidden="true" />
              )}
              <span>
                {verifying
                  ? t('ugc.verification.verifying')
                  : status === 'stale'
                    ? t('ugc.verification.reverifyOnCurrentData')
                    : t('ugc.verification.verifyLocally')}
              </span>
            </button>
          )}

          {onVerifyWithBox && (
            <button
              type="button"
              data-testid="ugc-verify-box-btn"
              disabled={verifying || !canVerifyLocally}
              onClick={() =>
                onVerifyWithBox({ forceOnCurrentData: status === 'stale' })
              }
              className={`${formButtonClass} min-h-[40px] sm:min-h-[34px] border-accent/35 bg-accent/12 text-[var(--color-accent-text)] enabled:hover:bg-accent/20`}
            >
              {verifying ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Cpu size={14} aria-hidden="true" />
              )}
              <span>{t('ugc.verification.verifyWithMyBox')}</span>
            </button>
          )}

          {!hasLocalBox && onVerifyWithBox && (
            <span className="text-[11px] text-text-muted">
              {t('ugc.verification.boxUnavailableHint')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
