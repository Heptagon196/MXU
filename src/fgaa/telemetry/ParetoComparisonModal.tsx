import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Award,
  BarChart3,
  ChevronDown,
  Clock,
  Info,
  Loader2,
  ShieldCheck,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { ModalDialog, ModalHeader } from '@/components/ui/Modal';
import { settingsSelectClass } from '@/components/settings/SettingsPrimitives';
import type { BattleEntry, FgaConfig } from '../battleLibrary';
import { readChaldeaConfig } from '../chaldeaConfig';
import { evaluateParetoPlans } from './paretoCalculator';
import { sharedTelemetryStore, type TelemetryStore } from './telemetryStore';
import type {
  ParetoPlanEvaluation,
  ParetoPlanInput,
  RunTelemetrySummary,
  TelemetryDeviceClass,
} from './types';

const SPRINT_PRESETS = [1, 2, 4, 8] as const;
const DEVICE_OPTIONS: ReadonlyArray<TelemetryDeviceClass | 'all'> = [
  'all',
  'windows_emu',
  'android_local',
  'android_vdisplay',
];

interface OptionalParetoMeta {
  apCost?: number;
  bonusCeCount?: number;
  baseDropsPerRun?: number;
  dropBonusMultiplier?: number;
  boxesPerRun?: number;
  bondPerRun?: number;
  questId?: string;
}

function readOptionalParetoMeta(data: FgaConfig): OptionalParetoMeta {
  const raw = data.fgaa_pareto;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  return {
    apCost: num(obj.apCost),
    bonusCeCount: num(obj.bonusCeCount),
    baseDropsPerRun: num(obj.baseDropsPerRun),
    dropBonusMultiplier: num(obj.dropBonusMultiplier),
    boxesPerRun: num(obj.boxesPerRun),
    bondPerRun: num(obj.bondPerRun),
    questId: typeof obj.questId === 'string' && obj.questId.trim() ? obj.questId.trim() : undefined,
  };
}

function estimateFromCommand(cmd: string): {
  turnsPlanned: number;
  skillCount: number;
  orderChangeCount: number;
  npCount: number;
} {
  if (!cmd.trim()) {
    return { turnsPlanned: 3, skillCount: 6, orderChangeCount: 0, npCount: 3 };
  }
  const waves = cmd.split(',').filter((part) => part.trim().length > 0);
  const turnsPlanned = Math.max(1, waves.length || 3);
  const skillCount = (cmd.match(/[a-l]/g) ?? []).length;
  const orderChangeCount = (cmd.match(/x/g) ?? []).length;
  const npCount = Math.max(1, (cmd.match(/[456]/g) ?? []).length);
  return { turnsPlanned, skillCount, orderChangeCount, npCount };
}

function inferBonusCeCount(data: FgaConfig, meta: OptionalParetoMeta): number {
  if (meta.bonusCeCount !== undefined) return meta.bonusCeCount;
  const chaldea = readChaldeaConfig(data);
  if (chaldea.kind === 'ready' && chaldea.value.formation) {
    const equipped = chaldea.value.formation.slots.filter((s) => s.ceId !== null && s.ceId > 0).length;
    if (equipped > 0) return Math.min(6, equipped);
  }
  return 5;
}

function resolveQuestId(data: FgaConfig, meta: OptionalParetoMeta, summary: RunTelemetrySummary | null): string | null {
  if (meta.questId) return meta.questId;
  const chaldea = readChaldeaConfig(data);
  if (chaldea.kind === 'ready' && chaldea.value.quest?.id) {
    return String(chaldea.value.quest.id);
  }
  return summary?.questId ?? null;
}

export function ParetoComparisonModal({
  open,
  onClose,
  entries,
  store = sharedTelemetryStore,
  defaultChartOpen = false,
}: {
  open: boolean;
  onClose: () => void;
  entries: BattleEntry[];
  store?: TelemetryStore;
  defaultChartOpen?: boolean;
}) {
  const { t } = useTranslation('fgaa');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [deviceFilter, setDeviceFilter] = useState<TelemetryDeviceClass | 'all'>('all');
  const [questFilter, setQuestFilter] = useState<string>('all');
  const [sprintHours, setSprintHours] = useState<number>(2);
  const [planAId, setPlanAId] = useState<string>('');
  const [planBId, setPlanBId] = useState<string>('');
  const [chartOpen, setChartOpen] = useState(defaultChartOpen);

  const hydrate = useCallback(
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
    if (!open) return;
    setChartOpen(defaultChartOpen);
    void hydrate(false);
    const unsub = store.subscribe(() => setRevision((r) => r + 1));
    return unsub;
  }, [open, hydrate, store, defaultChartOpen]);

  const rawPlanInputs = useMemo(() => {
    void revision;
    const allRuns = store.getRuns();
    return entries.map((entry) => {
      const name = String(entry.data.autoskill_name || t('newName'));
      const meta = readOptionalParetoMeta(entry.data);
      const matchingSummaries = store.getSummaries({
        planId: entry.id,
        ...(deviceFilter !== 'all' ? { deviceClass: deviceFilter } : {}),
      });
      // Fallback: match by plan name if runs used task/config name as planId
      const byNameSummaries =
        matchingSummaries.length > 0
          ? matchingSummaries
          : store.getSummaries({
              planId: name,
              ...(deviceFilter !== 'all' ? { deviceClass: deviceFilter } : {}),
            });
      const summary = byNameSummaries[0] ?? null;
      const questId = resolveQuestId(entry.data, meta, summary);
      const bonusCeCount = inferBonusCeCount(entry.data, meta);
      const apCost = meta.apCost ?? 40;
      const estimation = estimateFromCommand(String(entry.data.autoskill_cmd ?? ''));

      const input: ParetoPlanInput = {
        planId: entry.id,
        name,
        questId,
        deviceClass: deviceFilter !== 'all' ? deviceFilter : summary?.deviceClass ?? 'windows_emu',
        apCost,
        bonusCeCount,
        baseDropsPerRun: meta.baseDropsPerRun ?? 1,
        dropBonusMultiplier: meta.dropBonusMultiplier,
        boxesPerRun: meta.boxesPerRun,
        bondPerRun: meta.bondPerRun ?? 915,
        telemetry: summary,
        estimation,
      };
      return {
        input,
        bonusCeCount,
        apCost,
        questId,
        hasAnyRuns: allRuns.length > 0,
      };
    });
  }, [entries, store, deviceFilter, revision, t]);

  const availableQuests = useMemo(() => {
    const ids = new Set<string>();
    for (const item of rawPlanInputs) {
      if (item.questId) ids.add(item.questId);
    }
    return [...ids];
  }, [rawPlanInputs]);

  const filteredItems = useMemo(() => {
    if (questFilter === 'all') return rawPlanInputs;
    return rawPlanInputs.filter((item) => item.questId === questFilter);
  }, [rawPlanInputs, questFilter]);

  const metaById = useMemo(
    () => new Map(filteredItems.map((i) => [i.input.planId, i])),
    [filteredItems],
  );

  const comparison = useMemo(() => {
    return evaluateParetoPlans(
      filteredItems.map((i) => i.input),
      {
        sprintHours,
        defaultDeviceClass: deviceFilter === 'all' ? 'windows_emu' : deviceFilter,
      },
    );
  }, [filteredItems, sprintHours, deviceFilter]);

  const evals = comparison.evaluations;
  const evalById = useMemo(() => new Map(evals.map((e) => [e.planId, e])), [evals]);

  // Auto-select sensible default Plan A (Drop/AP best) vs Plan B (Throughput best)
  const resolvedPlanA = useMemo<ParetoPlanEvaluation | null>(() => {
    if (planAId && evalById.has(planAId)) return evalById.get(planAId)!;
    if (comparison.bestByDropPerApId && evalById.has(comparison.bestByDropPerApId)) {
      return evalById.get(comparison.bestByDropPerApId)!;
    }
    return evals[0] ?? null;
  }, [planAId, evalById, comparison.bestByDropPerApId, evals]);

  const resolvedPlanB = useMemo<ParetoPlanEvaluation | null>(() => {
    if (planBId && evalById.has(planBId) && planBId !== resolvedPlanA?.planId) {
      return evalById.get(planBId)!;
    }
    if (
      comparison.bestByThroughputId &&
      comparison.bestByThroughputId !== resolvedPlanA?.planId &&
      evalById.has(comparison.bestByThroughputId)
    ) {
      return evalById.get(comparison.bestByThroughputId)!;
    }
    return evals.find((e) => e.planId !== resolvedPlanA?.planId) ?? null;
  }, [planBId, evalById, resolvedPlanA, comparison.bestByThroughputId, evals]);

  const hasEstimatedPlans = evals.some((e) => e.dataSource === 'estimated');

  // Scatter plot scaling (SVG 520x190)
  const chartData = useMemo(() => {
    if (evals.length === 0) return null;
    const minDur = Math.min(...evals.map((e) => e.effectiveDurationSec));
    const maxDur = Math.max(...evals.map((e) => e.effectiveDurationSec));
    const minDrop = Math.min(...evals.map((e) => e.dropPerAp));
    const maxDrop = Math.max(...evals.map((e) => e.dropPerAp));
    const durSpan = Math.max(10, maxDur - minDur);
    const dropSpan = Math.max(0.01, maxDrop - minDrop);
    const padX = 46;
    const padY = 22;
    const width = 520;
    const height = 180;
    const plotW = width - padX * 2;
    const plotH = height - padY * 2;

    const points = evals.map((ev) => ({
      ev,
      x: padX + ((ev.effectiveDurationSec - minDur) / durSpan) * plotW,
      y: padY + plotH - ((ev.dropPerAp - minDrop) / dropSpan) * plotH,
    }));

    const frontierPoints = points
      .filter((p) => p.ev.isParetoFrontier)
      .sort((a, b) => a.x - b.x);

    return { width, height, padX, padY, plotW, plotH, points, frontierPoints };
  }, [evals]);

  const renderBadges = (ev: ParetoPlanEvaluation) => {
    const dominatorNames = ev.dominatedByIds
      .map((id) => evalById.get(id)?.name ?? id)
      .join(', ');
    return (
      <div className="flex flex-wrap items-center gap-1 mt-1">
        {ev.isParetoFrontier ? (
          <span
            data-testid={`pareto-frontier-badge-${ev.planId}`}
            className="inline-flex items-center gap-1 rounded-full border border-success/35 bg-success/12 px-2 py-0.5 text-[11px] font-semibold text-success"
          >
            <Award className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('telemetry.pareto.frontierBadge')}</span>
          </span>
        ) : (
          <span
            data-testid={`pareto-dominated-badge-${ev.planId}`}
            title={t('telemetry.pareto.dominatedBy', { names: dominatorNames })}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-muted"
          >
            <span>{t('telemetry.pareto.dominatedBadge')}</span>
          </span>
        )}
        <span
          data-testid={`pareto-source-badge-${ev.planId}`}
          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
            ev.dataSource === 'telemetry'
              ? 'border border-accent/30 bg-accent/10 text-[var(--color-accent-text)]'
              : 'border border-warning/30 bg-warning/10 text-warning'
          }`}
        >
          {ev.dataSource === 'telemetry'
            ? t('telemetry.pareto.samplesCount', { count: ev.sampleCount })
            : t('telemetry.pareto.dataSourceEstimated')}
        </span>
        {ev.highlights.includes('best_drop_per_ap') && (
          <span className="inline-flex items-center gap-0.5 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-[var(--color-accent-text)]">
            <TrendingUp className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('telemetry.pareto.bestDropPerAp')}</span>
          </span>
        )}
        {(ev.highlights.includes('best_boxes_per_hour') ||
          ev.highlights.includes('best_runs_per_hour')) && (
          <span className="inline-flex items-center gap-0.5 rounded-full border border-success/30 bg-success/12 px-2 py-0.5 text-[11px] font-medium text-success">
            <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('telemetry.pareto.bestPerHour')}</span>
          </span>
        )}
        {ev.highlights.includes('best_unattended') && (
          <span className="inline-flex items-center gap-0.5 rounded-full border border-border bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
            <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('telemetry.pareto.bestUnattended')}</span>
          </span>
        )}
      </div>
    );
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={t('telemetry.pareto.modalTitle')}
      data-testid="fgaa-pareto-modal"
      zIndexClass="z-50"
      mobileVariant="sheet"
      surface="primary"
      size="6xl"
      panelClassName="h-[92dvh] max-h-[92dvh] sm:h-[90vh] sm:max-h-[90vh]"
    >
      {/* Compact modal header (single bar, mobile-safe touch target) */}
      <ModalHeader
        icon={<BarChart3 className="h-4 w-4" aria-hidden="true" />}
        title={t('telemetry.pareto.modalTitle')}
        subtitle={t('telemetry.pareto.modalSubtitle')}
        onClose={onClose}
        closeLabel={t('telemetry.pareto.close')}
      />

      {/* Filter & sprint controls bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-bg-secondary/50 px-4 py-2.5">
        <div className="fgaa-no-scrollbar flex max-w-full items-center gap-1.5 overflow-x-auto">
          <span className="shrink-0 text-xs font-medium text-text-secondary">
            {t('telemetry.pareto.deviceFilterLabel')}
          </span>
          {DEVICE_OPTIONS.map((dev) => {
            const active = deviceFilter === dev;
            return (
              <button
                key={dev}
                type="button"
                aria-pressed={active}
                data-testid={`pareto-device-${dev}`}
                onClick={() => setDeviceFilter(dev)}
                className={`inline-flex min-h-[40px] sm:min-h-[30px] shrink-0 items-center rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  active
                    ? 'accent-action'
                    : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                }`}
              >
                {dev === 'all'
                  ? t('telemetry.pareto.deviceAll')
                  : t(`telemetry.flameBar.deviceClasses.${dev}`)}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {availableQuests.length > 1 && (
            <label className="flex items-center gap-1.5 text-xs text-text-secondary">
              <span>{t('telemetry.pareto.questFilterLabel')}</span>
              <select
                aria-label={t('telemetry.pareto.questFilterLabel')}
                value={questFilter}
                onChange={(e) => setQuestFilter(e.target.value)}
                className={`${settingsSelectClass} min-h-[40px] sm:min-h-[32px] py-1 text-xs`}
              >
                <option value="all">{t('telemetry.pareto.questAll')}</option>
                {availableQuests.map((qid) => (
                  <option key={qid} value={qid}>
                    #{qid}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div
            role="group"
            aria-label={t('telemetry.pareto.sprintHoursLabel')}
            className="flex items-center gap-1"
          >
            <Clock className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
            {SPRINT_PRESETS.map((hrs) => {
              const active = sprintHours === hrs;
              return (
                <button
                  key={hrs}
                  type="button"
                  aria-pressed={active}
                  data-testid={`pareto-sprint-${hrs}h`}
                  onClick={() => setSprintHours(hrs)}
                  className={`inline-flex min-h-[40px] sm:min-h-[30px] items-center rounded-full px-2.5 py-1 text-xs font-mono tabular-nums font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    active
                      ? 'accent-action'
                      : 'border border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
                  }`}
                >
                  {t('telemetry.pareto.sprintHoursValue', { hours: hrs })}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Single scrollable content body */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 space-y-4">
        {loading && evals.length === 0 ? (
          <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-text-secondary">
            <Loader2 className="h-4 w-4 animate-spin text-accent" />
            <span>{t('telemetry.pareto.loading')}</span>
          </div>
        ) : error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-error/30 bg-error/10 p-4 text-xs text-error"
          >
            <span>{t('telemetry.pareto.error', { message: error })}</span>
            <button
              type="button"
              onClick={() => void hydrate(true)}
              className="inline-flex min-h-[40px] sm:min-h-[32px] items-center rounded-lg border border-error/30 bg-bg-primary px-3 py-1 text-xs font-medium text-error hover:bg-bg-hover"
            >
              {t('telemetry.pareto.retry')}
            </button>
          </div>
        ) : evals.length === 0 ? (
          <div className="mx-auto max-w-md rounded-2xl border border-border bg-bg-secondary p-8 text-center space-y-2">
            <BarChart3 className="mx-auto h-8 w-8 text-text-muted" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-text-primary">
              {t('telemetry.pareto.emptyTitle')}
            </h3>
            <p className="text-xs text-text-secondary">{t('telemetry.pareto.emptyDesc')}</p>
          </div>
        ) : (
          <>
            {hasEstimatedPlans && (
              <div
                role="status"
                data-testid="pareto-estimated-banner"
                className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-warning"
              >
                <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t('telemetry.pareto.estimatedDisclaimer')}</span>
              </div>
            )}

            {/* Sprint Head-to-Head Delta Card (e.g., 2-hour sprint) */}
            {resolvedPlanA && resolvedPlanB && (
              <section
                data-testid="pareto-sprint-compare"
                className="rounded-2xl border border-border bg-bg-secondary p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                    {t('telemetry.pareto.sprintCompareTitle', { hours: sprintHours })}
                  </h3>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={t('telemetry.pareto.planALabel')}
                      value={resolvedPlanA.planId}
                      onChange={(e) => setPlanAId(e.target.value)}
                      className={`${settingsSelectClass} min-h-[40px] sm:min-h-[32px] py-1 text-xs`}
                    >
                      {evals.map((ev) => (
                        <option key={ev.planId} value={ev.planId}>
                          {ev.name}
                        </option>
                      ))}
                    </select>
                    <span className="text-xs font-semibold text-text-muted">vs</span>
                    <select
                      aria-label={t('telemetry.pareto.planBLabel')}
                      value={resolvedPlanB.planId}
                      onChange={(e) => setPlanBId(e.target.value)}
                      className={`${settingsSelectClass} min-h-[40px] sm:min-h-[32px] py-1 text-xs`}
                    >
                      {evals.map((ev) => (
                        <option key={ev.planId} value={ev.planId}>
                          {ev.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {(() => {
                  const boxDiff =
                    resolvedPlanB.sprintProjection.expectedBoxes -
                    resolvedPlanA.sprintProjection.expectedBoxes;
                  const winner = boxDiff >= 0 ? resolvedPlanB : resolvedPlanA;
                  const loser = boxDiff >= 0 ? resolvedPlanA : resolvedPlanB;
                  const diffBoxes = Math.abs(boxDiff);
                  const diffRuns = Math.abs(
                    winner.sprintProjection.expectedRuns - loser.sprintProjection.expectedRuns,
                  );
                  const diffSec = Math.max(
                    0,
                    Math.round(loser.effectiveDurationSec - winner.effectiveDurationSec),
                  );

                  return (
                    <div className="space-y-2.5">
                      <p
                        data-testid="pareto-sprint-summary"
                        className="rounded-xl border border-accent/30 bg-accent/10 px-3 py-2 text-xs font-medium text-[var(--color-accent-text)] font-mono tabular-nums"
                      >
                        {diffBoxes >= 0.1
                          ? t('telemetry.pareto.sprintSummaryFaster', {
                              winner: winner.name,
                              diffSec,
                              hours: sprintHours,
                              diffBoxes: diffBoxes.toFixed(1),
                              diffRuns: diffRuns.toFixed(1),
                            })
                          : t('telemetry.pareto.sprintSummaryEqual', { hours: sprintHours })}
                      </p>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {[resolvedPlanA, resolvedPlanB].map((plan) => (
                          <div
                            key={plan.planId}
                            className="rounded-xl border border-border bg-bg-primary px-3 py-2.5 space-y-1"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-semibold text-text-primary">
                                {plan.name}
                              </span>
                              <span className="shrink-0 font-mono tabular-nums text-xs text-text-secondary">
                                {Math.round(plan.effectiveDurationSec)}s
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums">
                              <span
                                className="text-text-secondary"
                                title={t('telemetry.pareto.dropPerApDefinition')}
                              >
                                {t('telemetry.pareto.colDropPerAp')}:{' '}
                                <strong className="text-text-primary">
                                  {(plan.dropPerAp * 100).toFixed(2)}
                                </strong>{' '}
                                <span className="text-[11px] text-text-muted">
                                  {t('telemetry.pareto.dropPerApUnit')}
                                </span>
                              </span>
                              <span className="font-semibold text-success">
                                {t('telemetry.pareto.sprintRunsBoxes', {
                                  runs: plan.sprintProjection.expectedRuns.toFixed(1),
                                  boxes: plan.sprintProjection.expectedBoxes.toFixed(1),
                                })}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}
              </section>
            )}

            {/* Collapsible Pareto Frontier Scatter Plot (collapsed by default) */}
            {chartData && evals.length >= 2 && (
              <section
                data-testid="pareto-chart-section"
                className="overflow-hidden rounded-2xl border border-border bg-bg-secondary"
              >
                <button
                  type="button"
                  data-testid="pareto-chart-toggle"
                  aria-expanded={chartOpen}
                  onClick={() => setChartOpen((prev) => !prev)}
                  className="flex min-h-[44px] sm:min-h-[40px] w-full items-center justify-between gap-2 px-4 py-2.5 text-left transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <TrendingUp className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                    <span className="truncate text-xs font-semibold text-text-primary">
                      {chartOpen
                        ? t('telemetry.pareto.hideChart')
                        : t('telemetry.pareto.viewChart')}
                    </span>
                    <span className="hidden sm:inline truncate text-[11px] text-text-muted">
                      {t('telemetry.pareto.chartTitle')}
                    </span>
                  </span>
                  <ChevronDown
                    className={`h-4 w-4 shrink-0 text-text-secondary transition-transform duration-150 ${chartOpen ? 'rotate-180' : ''}`}
                    aria-hidden="true"
                  />
                </button>
                {chartOpen && (
                  <div
                    data-testid="pareto-chart-body"
                    className="space-y-2 border-t border-border px-4 pb-4 pt-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                        {t('telemetry.pareto.chartTitle')}
                      </h3>
                      <div className="flex items-center gap-3 text-[11px] text-text-muted">
                        <span>{t('telemetry.pareto.chartXAxis')}</span>
                        <span>·</span>
                        <span>{t('telemetry.pareto.chartYAxis')}</span>
                      </div>
                    </div>
                    <div className="w-full overflow-x-auto">
                      <svg
                        viewBox={`0 0 ${chartData.width} ${chartData.height}`}
                        role="img"
                        aria-label={t('telemetry.pareto.chartTitle')}
                        className="h-44 w-full min-w-[300px]"
                      >
                        {/* Grid border */}
                        <rect
                          x={chartData.padX}
                          y={chartData.padY}
                          width={chartData.plotW}
                          height={chartData.plotH}
                          fill="none"
                          stroke="var(--color-border)"
                          strokeWidth="1"
                          rx="6"
                        />
                        {/* Frontier polyline */}
                        {chartData.frontierPoints.length >= 2 && (
                          <polyline
                            fill="none"
                            stroke="var(--color-accent)"
                            strokeWidth="2"
                            strokeDasharray="4 4"
                            points={chartData.frontierPoints
                              .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                              .join(' ')}
                          />
                        )}
                        {/* Plan points */}
                        {chartData.points.map((pt) => (
                          <g key={pt.ev.planId}>
                            <circle
                              cx={pt.x}
                              cy={pt.y}
                              r={pt.ev.isParetoFrontier ? 6 : 4.5}
                              fill={
                                pt.ev.isParetoFrontier
                                  ? 'var(--color-accent)'
                                  : 'var(--color-text-muted)'
                              }
                              stroke="var(--color-bg-secondary)"
                              strokeWidth="2"
                            />
                            <text
                              x={pt.x}
                              y={pt.y - 10}
                              textAnchor="middle"
                              fontSize="10"
                              fill="var(--color-text-primary)"
                            >
                              {pt.ev.name.length > 14 ? `${pt.ev.name.slice(0, 13)}…` : pt.ev.name}
                            </text>
                          </g>
                        ))}
                      </svg>
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* Desktop comparison table */}
            <div className="hidden md:block overflow-x-auto rounded-2xl border border-border bg-bg-secondary">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-border bg-bg-tertiary/40 text-text-secondary">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">{t('telemetry.pareto.colPlan')}</th>
                    <th className="px-3 py-2.5 font-semibold text-right">
                      {t('telemetry.pareto.colDuration')}
                    </th>
                    <th
                      className="px-3 py-2.5 font-semibold text-right"
                      title={t('telemetry.pareto.dropPerApDefinition')}
                    >
                      <span className="inline-flex items-center justify-end gap-1">
                        <span>{t('telemetry.pareto.colDropPerApWithUnit')}</span>
                        <Info className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                      </span>
                    </th>
                    <th className="px-3 py-2.5 font-semibold text-right">
                      {t('telemetry.pareto.colThroughput')}
                    </th>
                    <th className="px-3 py-2.5 font-semibold text-right">
                      {t('telemetry.pareto.colUnattended')}
                    </th>
                    <th className="px-4 py-2.5 font-semibold text-right">
                      {t('telemetry.pareto.colSprint', { hours: sprintHours })}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {evals.map((ev) => {
                    const meta = metaById.get(ev.planId);
                    return (
                      <tr
                        key={ev.planId}
                        data-testid={`pareto-row-${ev.planId}`}
                        data-frontier={ev.isParetoFrontier ? 'true' : 'false'}
                        className={ev.isParetoFrontier ? 'bg-bg-secondary' : 'bg-bg-primary/50'}
                      >
                        <td className="px-4 py-3 align-top">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-text-primary">{ev.name}</span>
                            {meta && (
                              <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-text-secondary">
                                {t('telemetry.pareto.bonusCeBadge', { count: meta.bonusCeCount })}
                              </span>
                            )}
                          </div>
                          {renderBadges(ev)}
                        </td>
                        <td className="px-3 py-3 text-right align-top font-mono tabular-nums">
                          <div className="font-semibold text-text-primary">
                            {Math.round(ev.effectiveDurationSec)}s
                          </div>
                          <div className="text-[11px] text-text-muted">
                            {t('telemetry.pareto.durationDetail', {
                              avg: Math.round(ev.avgDurationSec),
                              refresh: Math.round(ev.amortizedRefreshSec),
                              followup: Math.round(ev.followupExpectedSec),
                            })}
                          </div>
                        </td>
                        <td
                          className="px-3 py-3 text-right align-top font-mono tabular-nums"
                          title={t('telemetry.pareto.dropPerApDefinition')}
                        >
                          <div className="font-semibold text-text-primary">
                            {(ev.dropPerAp * 100).toFixed(2)}
                          </div>
                          <div className="text-[11px] text-text-muted">
                            {t('telemetry.pareto.dropPerApUnit')}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right align-top font-mono tabular-nums">
                          <div className="font-semibold text-text-primary">
                            {t('telemetry.pareto.boxesPerHour', {
                              boxes: ev.boxesPerHour.toFixed(2),
                            })}
                          </div>
                          <div className="text-[11px] text-text-secondary">
                            {t('telemetry.pareto.runsPerHour', {
                              runs: ev.runsPerHour.toFixed(1),
                            })}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right align-top font-mono tabular-nums font-medium text-success">
                          {Math.round(ev.unattendedRate * 100)}%
                        </td>
                        <td className="px-4 py-3 text-right align-top font-mono tabular-nums">
                          <div className="font-semibold text-text-primary">
                            {t('telemetry.pareto.sprintRunsBoxes', {
                              runs: ev.sprintProjection.expectedRuns.toFixed(1),
                              boxes: ev.sprintProjection.expectedBoxes.toFixed(1),
                            })}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile stacked cards (zero horizontal overflow at 390x844) */}
            <div className="space-y-2.5 md:hidden">
              {evals.map((ev) => {
                const meta = metaById.get(ev.planId);
                return (
                  <article
                    key={ev.planId}
                    data-testid={`pareto-card-${ev.planId}`}
                    data-frontier={ev.isParetoFrontier ? 'true' : 'false'}
                    className="rounded-2xl border border-border bg-bg-secondary p-3.5 space-y-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="truncate text-sm font-semibold text-text-primary">
                          {ev.name}
                        </h4>
                        {meta && (
                          <span className="shrink-0 rounded bg-bg-tertiary px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-text-secondary">
                            {t('telemetry.pareto.bonusCeBadge', { count: meta.bonusCeCount })}
                          </span>
                        )}
                      </div>
                      {renderBadges(ev)}
                    </div>

                    <dl className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums">
                      <div className="rounded-xl border border-border/70 bg-bg-primary p-2">
                        <dt className="font-sans text-[11px] text-text-secondary">
                          {t('telemetry.pareto.colDuration')}
                        </dt>
                        <dd className="mt-0.5 font-semibold text-text-primary">
                          {Math.round(ev.effectiveDurationSec)}s
                        </dd>
                      </div>
                      <div
                        className="rounded-xl border border-border/70 bg-bg-primary p-2"
                        title={t('telemetry.pareto.dropPerApDefinition')}
                      >
                        <dt className="font-sans text-[11px] text-text-secondary">
                          {t('telemetry.pareto.colDropPerApWithUnit')}
                        </dt>
                        <dd className="mt-0.5 font-semibold text-text-primary">
                          {(ev.dropPerAp * 100).toFixed(2)}{' '}
                          <span className="text-[10px] font-normal text-text-muted">
                            {t('telemetry.pareto.dropPerApUnit')}
                          </span>
                        </dd>
                      </div>
                      <div className="rounded-xl border border-border/70 bg-bg-primary p-2">
                        <dt className="font-sans text-[11px] text-text-secondary">
                          {t('telemetry.pareto.colThroughput')}
                        </dt>
                        <dd className="mt-0.5 font-semibold text-text-primary">
                          {t('telemetry.pareto.boxesPerHour', {
                            boxes: ev.boxesPerHour.toFixed(2),
                          })}
                        </dd>
                      </div>
                      <div className="rounded-xl border border-border/70 bg-bg-primary p-2">
                        <dt className="font-sans text-[11px] text-text-secondary">
                          {t('telemetry.pareto.colSprint', { hours: sprintHours })}
                        </dt>
                        <dd className="mt-0.5 font-semibold text-success">
                          {t('telemetry.pareto.sprintRunsBoxes', {
                            runs: ev.sprintProjection.expectedRuns.toFixed(1),
                            boxes: ev.sprintProjection.expectedBoxes.toFixed(1),
                          })}
                        </dd>
                      </div>
                    </dl>
                  </article>
                );
              })}
            </div>
          </>
        )}
      </div>
    </ModalDialog>
  );
}
