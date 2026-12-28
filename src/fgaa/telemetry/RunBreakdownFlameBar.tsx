import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Flame,
  Loader2,
  Monitor,
  Smartphone,
  TabletSmartphone,
} from 'lucide-react';
import {
  sharedTelemetryStore,
  type TelemetryStore,
} from './telemetryStore';
import type {
  RunPhaseDurationsMs,
  RunTelemetrySummary,
  TelemetryDeviceClass,
} from './types';

type PhaseKey = keyof RunPhaseDurationsMs;

const PHASE_META: ReadonlyArray<{
  key: PhaseKey;
  barClass: string;
  dotClass: string;
}> = [
  { key: 'navigation', barClass: 'bg-sky-500', dotClass: 'bg-sky-500' },
  { key: 'supportSearch', barClass: 'bg-amber-500', dotClass: 'bg-amber-500' },
  { key: 'skillPhase', barClass: 'bg-violet-500', dotClass: 'bg-violet-500' },
  { key: 'attackAndNp', barClass: 'bg-rose-500', dotClass: 'bg-rose-500' },
  { key: 'followupExtra', barClass: 'bg-orange-500', dotClass: 'bg-orange-500' },
  { key: 'settlement', barClass: 'bg-emerald-500', dotClass: 'bg-emerald-500' },
];

const DEVICE_ORDER: ReadonlyArray<TelemetryDeviceClass> = [
  'windows_emu',
  'android_local',
  'android_vdisplay',
];

function DeviceIcon({ deviceClass }: { deviceClass: TelemetryDeviceClass }) {
  if (deviceClass === 'windows_emu') return <Monitor className="h-3.5 w-3.5 shrink-0" />;
  if (deviceClass === 'android_vdisplay') {
    return <TabletSmartphone className="h-3.5 w-3.5 shrink-0" />;
  }
  return <Smartphone className="h-3.5 w-3.5 shrink-0" />;
}

function formatSec(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return sec >= 100 ? sec.toFixed(0) : sec.toFixed(1);
}

export function RunBreakdownFlameBar({
  planId,
  questId,
  store = sharedTelemetryStore,
}: {
  planId?: string | null;
  questId?: string | null;
  store?: TelemetryStore;
}) {
  const { t } = useTranslation('fgaa');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [selectedDevice, setSelectedDevice] = useState<TelemetryDeviceClass | null>(null);
  const [expanded, setExpanded] = useState(false);

  const loadTelemetry = useCallback(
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
    void loadTelemetry(false);
    const unsub = store.subscribe(() => setRevision((r) => r + 1));
    return unsub;
  }, [loadTelemetry, store]);

  const summaries = useMemo<RunTelemetrySummary[]>(() => {
    void revision;
    const scoped =
      planId || questId
        ? store.getSummaries({
            ...(planId ? { planId } : {}),
            ...(questId ? { questId } : {}),
            maxTrendPoints: 20,
          })
        : [];
    const list = scoped.length > 0 ? scoped : store.getSummaries({ maxTrendPoints: 20 });
    return [...list].sort(
      (a, b) =>
        DEVICE_ORDER.indexOf(a.deviceClass) - DEVICE_ORDER.indexOf(b.deviceClass),
    );
  }, [store, planId, questId, revision]);

  const activeSummary = useMemo<RunTelemetrySummary | null>(() => {
    if (summaries.length === 0) return null;
    if (selectedDevice) {
      const found = summaries.find((s) => s.deviceClass === selectedDevice);
      if (found) return found;
    }
    return summaries[0];
  }, [summaries, selectedDevice]);

  if (loading && summaries.length === 0) {
    return (
      <div
        role="status"
        data-testid="fgaa-flame-bar-loading"
        className="flex items-center gap-2 rounded-xl border border-border bg-bg-primary px-3 py-2 text-xs text-text-secondary"
      >
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
        <span>{t('telemetry.flameBar.loading')}</span>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        data-testid="fgaa-flame-bar-error"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-error"
      >
        <span className="min-w-0 flex-1 break-words">
          {t('telemetry.flameBar.error', { message: error })}
        </span>
        <button
          type="button"
          onClick={() => void loadTelemetry(true)}
          className="inline-flex min-h-[40px] sm:min-h-[28px] items-center rounded-lg border border-error/30 bg-bg-primary px-2.5 py-1 text-xs font-medium text-error hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {t('telemetry.flameBar.retry')}
        </button>
      </div>
    );
  }

  if (!activeSummary) {
    return null;
  }

  const totalPhaseMs = PHASE_META.reduce(
    (sum, p) => sum + Math.max(0, activeSummary.meanPhasesMs[p.key]),
    0,
  );
  const safeTotalMs = Math.max(1, totalPhaseMs);

  let topPhase: PhaseKey = 'attackAndNp';
  let topPhaseMs = -1;
  for (const p of PHASE_META) {
    const val = Math.max(0, activeSummary.meanPhasesMs[p.key]);
    if (val > topPhaseMs) {
      topPhaseMs = val;
      topPhase = p.key;
    }
  }
  const topPhasePct = Math.round((Math.max(0, topPhaseMs) / safeTotalMs) * 100);

  const trendPoints = activeSummary.trend;
  const maxTrendMs = Math.max(
    1,
    ...trendPoints.map((pt) => pt.totalDurationMs),
  );

  return (
    <section
      data-testid="fgaa-run-breakdown-flame-bar"
      aria-label={t('telemetry.flameBar.title')}
      className="rounded-xl border border-border bg-bg-primary p-3 space-y-2.5"
    >
      {/* Header & deviceClass switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Flame className="h-4 w-4 shrink-0 text-[var(--color-accent-text)]" aria-hidden="true" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-xs font-semibold text-text-primary">
                {t('telemetry.flameBar.title')}
              </h3>
              <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium font-mono tabular-nums text-text-secondary">
                {t('telemetry.flameBar.cleanRuns', { count: activeSummary.cleanSampleCount })}
              </span>
            </div>
          </div>
        </div>

        {summaries.length > 0 && (
          <div
            role="tablist"
            aria-label={t('telemetry.flameBar.deviceFilterAria')}
            className="fgaa-no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto"
          >
            {summaries.map((item) => {
              const isSelected = item.deviceClass === activeSummary.deviceClass;
              return (
                <button
                  key={item.deviceClass}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-testid={`flame-device-tab-${item.deviceClass}`}
                  onClick={() => setSelectedDevice(item.deviceClass)}
                  className={`inline-flex min-h-[40px] sm:min-h-[28px] shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    isSelected
                      ? 'accent-action'
                      : 'border border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover'
                  }`}
                >
                  <DeviceIcon deviceClass={item.deviceClass} />
                  <span>{t(`telemetry.flameBar.deviceClasses.${item.deviceClass}`)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Contaminated runs exclusion badge + top bottleneck */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 font-medium text-[var(--color-accent-text)]">
          {t('telemetry.flameBar.bottleneckLabel', {
            phase: t(`telemetry.flameBar.phases.${topPhase}`),
            percent: topPhasePct,
          })}
        </span>
        {activeSummary.contaminatedCount > 0 && (
          <span
            data-testid="fgaa-flame-contaminated-badge"
            className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 font-medium text-warning"
          >
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>
              {t('telemetry.flameBar.contaminatedBadge', {
                count: activeSummary.contaminatedCount,
              })}
            </span>
          </span>
        )}
      </div>

      {/* 6-Phase Stacked Flame Bar (color segments only, zero text inside narrow bars) */}
      <div
        role="img"
        aria-label={t('telemetry.flameBar.subtitle')}
        data-testid="fgaa-flame-bar-track"
        className="flex h-3.5 w-full overflow-hidden rounded-full bg-bg-tertiary p-0.5 gap-0.5"
      >
        {PHASE_META.map((phase) => {
          const valMs = Math.max(0, activeSummary.meanPhasesMs[phase.key]);
          if (valMs <= 0) return null;
          const pct = (valMs / safeTotalMs) * 100;
          return (
            <div
              key={phase.key}
              data-testid={`flame-segment-${phase.key}`}
              style={{ width: `${Math.max(pct, 1.5)}%` }}
              title={`${t(`telemetry.flameBar.phases.${phase.key}`)}: ${formatSec(valMs)}s (${Math.round(pct)}%)`}
              className={`h-full first:rounded-l-full last:rounded-r-full ${phase.barClass}`}
            />
          );
        })}
      </div>

      {/* Clean semantic 6-phase legend with font-mono tabular-nums */}
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-6">
        {PHASE_META.map((phase) => {
          const valMs = Math.max(0, activeSummary.meanPhasesMs[phase.key]);
          const pct = Math.round((valMs / safeTotalMs) * 100);
          return (
            <div
              key={phase.key}
              className="flex min-w-0 items-center justify-between gap-1.5 rounded-lg border border-border/70 bg-bg-secondary px-2 py-1.5 text-[11px]"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${phase.dotClass}`} aria-hidden="true" />
                <span className="truncate text-text-secondary">
                  {t(`telemetry.flameBar.phases.${phase.key}`)}
                </span>
              </span>
              <span className="shrink-0 font-mono tabular-nums font-medium text-text-primary">
                {t('telemetry.flameBar.secondsShort', { sec: formatSec(valMs) })}
                <span className="ml-1 text-text-muted">{pct}%</span>
              </span>
            </div>
          );
        })}
      </div>

      {/* KPI Strip + Expandable Trend */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
        <dl className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <div className="flex items-baseline gap-1.5">
            <dt className="text-text-secondary">{t('telemetry.flameBar.totalDuration')}</dt>
            <dd
              data-testid="fgaa-flame-clean-avg"
              className="font-mono tabular-nums font-semibold text-text-primary"
            >
              {t('telemetry.flameBar.secondsShort', { sec: formatSec(activeSummary.meanDurationMs) })}
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-text-secondary">{t('telemetry.flameBar.medianDuration')}</dt>
            <dd className="font-mono tabular-nums font-medium text-text-primary">
              {t('telemetry.flameBar.secondsShort', { sec: formatSec(activeSummary.medianDurationMs) })}
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-text-secondary">{t('telemetry.flameBar.unattendedRate')}</dt>
            <dd className="font-mono tabular-nums font-medium text-success">
              {Math.round(activeSummary.unattendedRate * 100)}%
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-text-secondary">{t('telemetry.flameBar.actual3TRate')}</dt>
            <dd className="font-mono tabular-nums font-medium text-text-primary">
              {Math.round(activeSummary.actual3TRate * 100)}%
            </dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-text-secondary">{t('telemetry.flameBar.avgRefreshes')}</dt>
            <dd className="font-mono tabular-nums font-medium text-text-primary">
              {t('telemetry.flameBar.refreshShort', {
                count: Number(activeSummary.avgSupportRefreshes.toFixed(1)),
              })}
            </dd>
          </div>
        </dl>

        {trendPoints.length > 1 && (
          <button
            type="button"
            aria-expanded={expanded}
            data-testid="fgaa-flame-trend-toggle"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex min-h-[40px] sm:min-h-[28px] items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span>
              {expanded
                ? t('telemetry.flameBar.collapseDetails')
                : t('telemetry.flameBar.expandDetails')}
            </span>
            {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        )}
      </div>

      {expanded && trendPoints.length > 0 && (
        <div
          data-testid="fgaa-flame-trend-panel"
          className="rounded-lg border border-border/70 bg-bg-secondary p-2.5 space-y-1.5"
        >
          <div className="text-[11px] font-medium text-text-secondary">
            {t('telemetry.flameBar.trendTitle')}
          </div>
          <div
            role="list"
            aria-label={t('telemetry.flameBar.trendAria')}
            className="flex h-16 items-end gap-1 overflow-x-auto fgaa-no-scrollbar pt-1"
          >
            {trendPoints.map((pt) => {
              const heightPct = Math.max(12, Math.round((pt.totalDurationMs / maxTrendMs) * 100));
              return (
                <div
                  key={pt.runId}
                  role="listitem"
                  title={`${formatSec(pt.totalDurationMs)}s · ${pt.turnsActual}T${pt.contaminated ? ' (!)' : ''}`}
                  className="flex h-full min-w-[10px] flex-1 flex-col items-center justify-end"
                >
                  <div
                    style={{ height: `${heightPct}%` }}
                    className={`w-full rounded-t-sm transition-opacity ${
                      pt.contaminated ? 'bg-warning' : 'bg-accent'
                    }`}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
