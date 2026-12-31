import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ExtendedSupportCriteria } from '../partyEditorConfig';
import { sharedTelemetryStore, type TelemetryStore } from './telemetryStore';
import type {
  SupportLiquidityProfile,
  SupportRelaxationSuggestion,
  TelemetryServer,
  TelemetrySupportClassTab,
} from './types';

function resolveProfileIdForServer(
  profile: SupportLiquidityProfile,
  server: TelemetryServer,
  preferredProfileId: string,
): string {
  const prefix = `${server}::`;
  let preferredDraws = 0;
  let bestProfileId = preferredProfileId;
  let bestDraws = -1;

  for (const [key, pool] of Object.entries(profile.pools)) {
    if (!key.startsWith(prefix)) continue;
    const parts = key.split('::');
    if (parts.length < 3) continue;
    const pid = parts[1];
    if (pid === preferredProfileId) {
      preferredDraws = Math.max(preferredDraws, pool.totalIndependentDraws);
    }
    if (pool.totalIndependentDraws > bestDraws) {
      bestDraws = pool.totalIndependentDraws;
      bestProfileId = pid;
    }
  }

  return preferredDraws > 0 ? preferredProfileId : bestProfileId;
}

function formatSuggestionValue(
  value: string | number | boolean | null,
  unlimitedLabel: string,
  yesLabel: string,
  noLabel: string,
): string {
  if (value === null || value === undefined || value === '') return unlimitedLabel;
  if (typeof value === 'boolean') return value ? yesLabel : noLabel;
  return String(value);
}

export function SupportLiquidityBar({
  criteria,
  server,
  profileId = 'default',
  resolvedClassTab,
  onApplyPatch,
  store = sharedTelemetryStore,
  defaultDetailsOpen = false,
  initialLoading = true,
}: {
  criteria: ExtendedSupportCriteria;
  server: TelemetryServer;
  profileId?: string;
  resolvedClassTab?: TelemetrySupportClassTab;
  onApplyPatch: (patch: Partial<ExtendedSupportCriteria>, label: string) => void;
  store?: TelemetryStore;
  defaultDetailsOpen?: boolean;
  initialLoading?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const [loading, setLoading] = useState(initialLoading);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [detailsOpen, setDetailsOpen] = useState(defaultDetailsOpen);
  const [relaxOpen, setRelaxOpen] = useState(false);

  const loadLiquidity = useCallback(
    async (force = false) => {
      setLoading(true);
      setError(null);
      try {
        await store.hydrate(force);
        setRevision((r) => r + 1);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [store],
  );

  useEffect(() => {
    void loadLiquidity(false);
    const unsub = store.subscribe(() => setRevision((r) => r + 1));
    return unsub;
  }, [loadLiquidity, store]);

  const effectiveProfileId = useMemo(() => {
    void revision;
    return resolveProfileIdForServer(store.getLiquidityProfile(), server, profileId);
  }, [store, server, profileId, revision]);

  const estimateOptions = useMemo(
    () => ({
      server,
      profileId: effectiveProfileId,
      resolvedClassTab,
    }),
    [server, effectiveProfileId, resolvedClassTab],
  );

  const estimate = useMemo(() => {
    void revision;
    return store.estimateScarcity(criteria, estimateOptions);
  }, [store, criteria, estimateOptions, revision]);

  const suggestions = useMemo<SupportRelaxationSuggestion[]>(() => {
    void revision;
    if (estimate.status !== 'ready') return [];
    return store.getRelaxationSuggestions(criteria, estimateOptions);
  }, [store, criteria, estimateOptions, estimate.status, revision]);

  if (loading) {
    return (
      <div
        role="status"
        data-testid="support-liquidity-loading"
        className="mt-3 flex items-center gap-2 rounded-xl border border-border bg-bg-secondary px-3 py-2.5 text-xs text-text-secondary"
      >
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
        <span>{t('telemetry.liquidity.loading')}</span>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        data-testid="support-liquidity-error"
        className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-error/30 bg-error/10 px-3 py-2.5 text-xs text-error"
      >
        <span className="min-w-0 flex-1 break-words">
          {t('telemetry.liquidity.error', { message: error })}
        </span>
        <button
          type="button"
          onClick={() => void loadLiquidity(true)}
          className="inline-flex min-h-[40px]! sm:min-h-[30px]! items-center rounded-lg! border! border-error/40! bg-bg-primary! px-2.5! py-1! text-xs! font-medium! text-error! hover:bg-bg-hover!"
        >
          {t('telemetry.liquidity.retry')}
        </button>
      </div>
    );
  }

  // Strict < 15 independent draws guard: calm neutral single-line hint (never a loud warning box)
  if (estimate.status === 'insufficient_samples' || estimate.hitRate === null) {
    return (
      <section
        aria-label={t('telemetry.liquidity.ariaLabel')}
        data-testid="support-liquidity-bar"
        data-status="insufficient_samples"
        className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border bg-bg-secondary/70 px-3 py-2 text-xs text-text-secondary"
      >
        <Info className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
        <span
          data-testid="support-liquidity-insufficient-title"
          title={t('telemetry.liquidity.insufficientDesc', {
            min: estimate.minRequiredDraws,
          })}
          className="min-w-0 flex-1 break-words"
        >
          {t('telemetry.liquidity.insufficientCompact', {
            count: estimate.independentDraws,
            min: estimate.minRequiredDraws,
          })}
        </span>
        {estimate.cachedReuseDetected && (
          <span className="rounded-full border border-border bg-bg-tertiary px-2 py-0.5 text-[11px] font-mono tabular-nums font-medium text-text-secondary">
            {t('telemetry.liquidity.cachedReuseNote', {
              streak: estimate.reuseStreakAvg.toFixed(1),
            })}
          </span>
        )}
      </section>
    );
  }

  const hitPct = Math.round(estimate.hitRate * 100);
  const coldStart = Number((estimate.coldStartRefreshes ?? 0).toFixed(1));
  const amortizedSec = Math.round(estimate.amortizedSupportCostSec ?? 0);
  const amortizedRefreshes = Number((estimate.amortizedRefreshesPerRun ?? 0).toFixed(1));

  const toneClass =
    estimate.hitRate < 0.15
      ? 'border-warning/35 bg-warning/10'
      : estimate.hitRate < 0.4
        ? 'border-accent/35 bg-accent/10'
        : 'border-success/35 bg-success/12';

  const headlineTextClass =
    estimate.hitRate < 0.15
      ? 'text-warning'
      : estimate.hitRate < 0.4
        ? 'text-[var(--color-accent-text)]'
        : 'text-success';

  const handleApplySuggestion = (suggestion: SupportRelaxationSuggestion) => {
    const label = t(suggestion.labelKey, {
      defaultValue: t(`telemetry.liquidity.dimensions.${suggestion.dimension}`, {
        defaultValue: suggestion.dimension,
      }),
    });
    onApplyPatch(suggestion.patch, label);
    toast.success(t('telemetry.liquidity.relaxationAppliedToast', { label }));
  };

  return (
    <section
      aria-label={t('telemetry.liquidity.ariaLabel')}
      data-testid="support-liquidity-bar"
      data-status="ready"
      className={`mt-3 rounded-xl border p-3 space-y-2.5 ${toneClass}`}
    >
      {/* Primary single-line headline: Hit Rate + Amortized Support Search Time */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className={`flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold ${headlineTextClass}`}
        >
          {estimate.hitRate < 0.15 ? (
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Activity className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span data-testid="support-liquidity-hit-rate" className="font-mono tabular-nums">
            {t('telemetry.liquidity.hitRate', { rate: hitPct })}
          </span>
          <span aria-hidden="true" className="text-text-muted">
            ·
          </span>
          <span
            data-testid="support-liquidity-amortized-cost"
            className="font-mono tabular-nums text-text-primary"
          >
            {t('telemetry.liquidity.amortizedSearchCost', { sec: amortizedSec })}
          </span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {/* Secondary metrics disclosure toggle */}
          <button
            type="button"
            aria-expanded={detailsOpen}
            data-testid="support-liquidity-details-toggle"
            onClick={() => setDetailsOpen((prev) => !prev)}
            className="inline-flex min-h-[40px]! sm:min-h-[32px]! shrink-0 items-center gap-1 rounded-lg! border! border-border! bg-bg-secondary/90! px-2.5! py-1! text-xs! font-medium! text-text-secondary! hover:bg-bg-hover! hover:text-text-primary!"
          >
            <span>
              {detailsOpen
                ? t('telemetry.liquidity.hideDetails')
                : t('telemetry.liquidity.viewDetails')}
            </span>
            {detailsOpen ? (
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>

          {/* Toggle relaxation sensitivity panel (with ! overrides for .fgaa-formation CSS) */}
          <button
            type="button"
            aria-expanded={relaxOpen}
            data-testid="support-liquidity-relax-toggle"
            onClick={() => setRelaxOpen((prev) => !prev)}
            className="inline-flex min-h-[40px]! sm:min-h-[32px]! shrink-0 items-center gap-1.5 rounded-lg! border! border-accent/40! bg-accent/12! px-3! py-1.5! text-xs! font-semibold! text-[var(--color-accent-text)]! hover:bg-accent/20!"
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {relaxOpen
                ? t('telemetry.liquidity.hideRelaxations')
                : t('telemetry.liquidity.viewRelaxations')}
            </span>
            {relaxOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* Collapsible secondary statistical metrics (5 items folded by default) */}
      {detailsOpen && (
        <div
          data-testid="support-liquidity-details-panel"
          className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-xl border border-border bg-bg-secondary/90 px-3 py-2 text-xs text-text-secondary"
        >
          <span className="rounded-full border border-border bg-bg-primary px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums">
            {t('telemetry.liquidity.sampleMeta', { count: estimate.independentDraws })}
          </span>
          <span className="rounded-full border border-border bg-bg-primary px-2 py-0.5 text-[11px] font-medium">
            {estimate.windowUsed === 'recent_7d_ewma'
              ? t('telemetry.liquidity.windowRecent')
              : t('telemetry.liquidity.windowLong')}
          </span>
          <span className="font-mono tabular-nums">
            {t('telemetry.liquidity.coldStart', { count: coldStart })}
          </span>
          <span aria-hidden="true">·</span>
          <span data-testid="support-liquidity-reuse-note" className="font-mono tabular-nums">
            {estimate.cachedReuseDetected
              ? t('telemetry.liquidity.cachedReuseNote', {
                  streak: estimate.reuseStreakAvg.toFixed(1),
                })
              : t('telemetry.liquidity.perRunRefreshNote', {
                  count: amortizedRefreshes,
                })}
          </span>
          {estimate.cachedReuseDetected && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {t('telemetry.liquidity.perRunRefreshNote', {
                  count: amortizedRefreshes,
                })}
              </span>
            </>
          )}
        </div>
      )}

      {/* Inline collapsible single-dimension relaxation panel (zero z-index conflict) */}
      {relaxOpen && (
        <div
          data-testid="support-liquidity-relax-panel"
          className="rounded-xl border border-border bg-bg-secondary p-3 space-y-2.5"
        >
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-text-primary">
              {t('telemetry.liquidity.relaxationTitle')}
            </div>
            <p className="text-[11px] text-text-secondary">
              {t('telemetry.liquidity.relaxationSubtitle')}
            </p>
          </div>

          {suggestions.length === 0 ? (
            <p className="text-xs text-text-muted py-1">
              {t('telemetry.liquidity.relaxationEmpty')}
            </p>
          ) : (
            <ul className="space-y-2">
              {suggestions.map((suggestion, idx) => {
                const label = t(suggestion.labelKey, {
                  defaultValue: t(`telemetry.liquidity.dimensions.${suggestion.dimension}`, {
                    defaultValue: suggestion.dimension,
                  }),
                });
                const newPct = Math.round(suggestion.newHitRate * 100);
                const liftPct = Math.round(suggestion.hitRateLift * 100);
                const fromText = formatSuggestionValue(
                  suggestion.fromValue,
                  t('telemetry.liquidity.unlimited'),
                  t('formation.yes'),
                  t('formation.no'),
                );
                const toText = formatSuggestionValue(
                  suggestion.toValue,
                  t('telemetry.liquidity.unlimited'),
                  t('formation.yes'),
                  t('formation.no'),
                );

                return (
                  <li
                    key={`${suggestion.dimension}:${suggestion.labelKey}:${idx}`}
                    data-testid={`support-relax-item-${suggestion.dimension}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg-primary px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-semibold text-text-primary">{label}</span>
                        <span className="font-mono tabular-nums text-[11px] text-text-muted">
                          {fromText} → {toText}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums">
                        <span className="font-semibold text-success">
                          {t('telemetry.liquidity.relaxationLift', {
                            before: hitPct,
                            after: newPct,
                            lift: liftPct,
                          })}
                        </span>
                        {suggestion.savedSecPerRun > 0.5 && (
                          <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-text-secondary">
                            {t('telemetry.liquidity.savedPerRun', {
                              sec: suggestion.savedSecPerRun.toFixed(1),
                            })}
                          </span>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      data-testid={`support-relax-apply-${suggestion.dimension}`}
                      onClick={() => handleApplySuggestion(suggestion)}
                      className="accent-action inline-flex min-h-[40px]! sm:min-h-[30px]! shrink-0 items-center gap-1 rounded-lg! border-transparent! px-3! py-1! text-xs! font-semibold! hover:opacity-90!"
                    >
                      <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{t('telemetry.liquidity.relaxationApply')}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
