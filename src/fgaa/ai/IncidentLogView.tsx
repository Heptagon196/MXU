import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronDown, Copy, FileText, ShieldCheck } from 'lucide-react';
import clsx from 'clsx';
import { toast } from 'sonner';
import { sharedIncidentRecorder } from './aiHostBridge';
import type { IncidentRecord, SanitizedExportBundle } from './incidentRecorder';

const RAW_IDENTIFIER_RE = /^[A-Za-z0-9_.:/-]+$/;

function normalizeIdentifier(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

export function formatIncidentAnomalyCode(code: string, t: TFunction<'fgaa'>): string {
  const trimmed = code.trim();
  if (!trimmed) return t('incidentExtra.unknownAnomalyFallback');
  const normalized = normalizeIdentifier(trimmed);

  const runtimeReason = t(`runtime.reasons.${normalized}`, { defaultValue: '' });
  if (runtimeReason) return runtimeReason;

  const extraReason = t(`incidentExtra.anomalyCodes.${normalized}`, { defaultValue: '' });
  if (extraReason) return extraReason;

  if (!RAW_IDENTIFIER_RE.test(trimmed)) return trimmed;
  return t('incidentExtra.unknownAnomalyFallback');
}

export function formatIncidentStepOrAction(raw: string, t: TFunction<'fgaa'>): string {
  const trimmed = raw.trim();
  if (!trimmed) return t('incidentExtra.stepActionFallback');
  const normalized = normalizeIdentifier(trimmed);

  const directAction = t(`incidentExtra.actions.${normalized}`, { defaultValue: '' });
  if (directAction) return directAction;

  if (trimmed.startsWith('game.capture:')) {
    return t('incidentExtra.actions.game_capture');
  }
  if (trimmed.startsWith('game.click:')) {
    return t('incidentExtra.actions.game_click');
  }
  if (trimmed.startsWith('record_event:')) {
    return t('incidentExtra.actions.record_event');
  }
  if (normalized.startsWith('local_retry')) {
    return t('incidentExtra.actions.local_retry');
  }

  const waveMatch = normalized.match(/^battle_wave(\d+)_/);
  if (waveMatch) {
    return t('incidentExtra.battleWaveStep', { wave: waveMatch[1] });
  }
  const settledMatch = normalized.match(/^battle_run_(\d+)_settled$/);
  if (settledMatch) {
    return t('incidentExtra.battleRunSettled', { run: settledMatch[1] });
  }

  const runtimeReason = t(`runtime.reasons.${normalized}`, { defaultValue: '' });
  if (runtimeReason) return runtimeReason;

  if (!RAW_IDENTIFIER_RE.test(trimmed)) return trimmed;
  return t('incidentExtra.stepActionFallback');
}

export function IncidentLogView({
  incidentsOverrideForTest,
  defaultDetailsOpenForTest = false,
}: {
  incidentsOverrideForTest?: IncidentRecord[];
  defaultDetailsOpenForTest?: boolean;
} = {}) {
  const { t } = useTranslation('fgaa');
  const [incidents] = useState<IncidentRecord[]>(
    () => incidentsOverrideForTest ?? sharedIncidentRecorder.listIncidents(),
  );
  const [selectedId, setSelectedId] = useState<string | null>(incidents[0]?.incidentId ?? null);
  const [detailsOpen, setDetailsOpen] = useState(defaultDetailsOpenForTest);
  const [bundle, setBundle] = useState<SanitizedExportBundle | null>(null);
  const [copied, setCopied] = useState(false);

  const selected = incidents.find((i) => i.incidentId === selectedId) ?? null;

  const formatRecoveryOutcome = (outcome: string) =>
    t(`ai.incident.recoveryOutcome.${outcome}`, { defaultValue: outcome });

  const formatActor = (actor: string) =>
    t(`ai.incident.actor.${actor}`, { defaultValue: actor });

  const formatEventOutcome = (outcome: string) =>
    t(`ai.incident.outcome.${outcome}`, { defaultValue: outcome });

  const handleGenerateReport = (incident: IncidentRecord) => {
    const out = sharedIncidentRecorder.exportDiagnosticBundle(incident.incidentId, {});
    setBundle(out);
    setCopied(false);
    setDetailsOpen(true);
  };

  const handleCopy = async () => {
    if (!bundle) return;
    try {
      await navigator.clipboard.writeText(bundle.reportMd);
      setCopied(true);
      toast.success(t('ai.incident.copied'));
    } catch {
      setCopied(false);
      toast.error(t('ai.incident.copyFailed'));
    }
  };

  if (incidents.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-bg-secondary/50 p-6 text-center text-xs text-text-secondary space-y-2">
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-bg-secondary text-accent">
          <ShieldCheck className="h-5 w-5" />
        </div>
        <p className="font-medium text-text-primary">{t('ai.incident.emptyTitle')}</p>
        <p className="mx-auto max-w-md leading-relaxed">{t('ai.incident.emptyDesc')}</p>
      </div>
    );
  }

  return (
    <div className="space-y-3 p-1 text-xs" data-testid="incident-log-view">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('ai.incident.emptyTitle')}>
        {incidents.map((inc) => {
          const isSelected = inc.incidentId === selectedId;
          const readableAnomaly = formatIncidentAnomalyCode(inc.firstAnomalyCode, t);
          return (
            <button
              key={inc.incidentId}
              type="button"
              aria-pressed={isSelected}
              onClick={() => {
                setSelectedId(inc.incidentId);
                setBundle(null);
              }}
              className={clsx(
                'min-h-[40px] sm:min-h-0 rounded-lg border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                isSelected
                  ? 'border-accent bg-accent/10 text-text-primary'
                  : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover',
              )}
            >
              <div className="font-medium">
                {readableAnomaly} · {formatRecoveryOutcome(inc.recoveryOutcome)}
              </div>
              <div className="text-[11px] opacity-80">
                {t('ai.incident.progress', {
                  from: inc.progressAtInterrupt,
                  to: inc.finalProgress,
                })}
              </div>
            </button>
          );
        })}
      </div>

      {selected && (
        <div className="rounded-xl border border-border bg-bg-primary p-3 space-y-2.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <div
                data-testid="incident-anomaly-headline"
                className="font-semibold text-text-primary"
              >
                {formatIncidentAnomalyCode(selected.firstAnomalyCode, t)}
              </div>
              <div data-testid="incident-anomaly-stage" className="text-text-secondary">
                {t('incidentExtra.anomalyLocation', {
                  step: formatIncidentStepOrAction(selected.firstAnomalyStep, t),
                })}
              </div>
              <div className="text-text-secondary">
                {t('ai.incident.goalAndOutcome', {
                  goal: selected.targetGoalSummary,
                  outcome: formatRecoveryOutcome(selected.recoveryOutcome),
                })}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="incident-generate-report-btn"
                onClick={() => handleGenerateReport(selected)}
                className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1.5 text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('ai.incident.generateReport')}</span>
              </button>
              <button
                type="button"
                data-testid="incident-details-toggle"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((prev) => !prev)}
                className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1.5 text-text-secondary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <span>
                  {detailsOpen
                    ? t('incidentExtra.detailsToggleHide')
                    : t('incidentExtra.detailsToggleShow')}
                </span>
                <ChevronDown
                  className={clsx(
                    'h-3.5 w-3.5 shrink-0 transition-transform duration-150',
                    detailsOpen && 'rotate-180',
                  )}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>

          {detailsOpen && (
            <div
              data-testid="incident-details-panel"
              className="space-y-2.5 border-t border-border pt-2.5"
            >
              <p
                data-testid="incident-raw-code-line"
                className="break-all rounded-lg bg-bg-secondary px-2.5 py-1.5 font-mono text-[11px] text-text-muted"
              >
                {t('incidentExtra.rawCodeLabel', {
                  code: selected.firstAnomalyCode,
                  step: selected.firstAnomalyStep,
                })}
              </p>

              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-text-secondary">
                  {t('incidentExtra.timelineHeading')}
                </div>
                <ol
                  data-testid="incident-timeline-list"
                  className="space-y-1 list-decimal pl-4 text-text-secondary"
                >
                  {selected.timeline.map((ev) => (
                    <li key={ev.eventId} className="break-words">
                      <span className="font-medium text-text-primary">
                        {formatActor(ev.actor)} · {formatIncidentStepOrAction(ev.actionId, t)}
                      </span>
                      <span className="ml-1 font-mono text-[11px] text-text-muted">
                        [{ev.eventId} / {ev.actionId}]
                      </span>
                      : {ev.observed} ({formatEventOutcome(ev.outcome)})
                    </li>
                  ))}
                </ol>
              </div>

              {bundle && (
                <div className="space-y-2 border-t border-border pt-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t('ai.incident.sanitizedReady')}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      <span>{copied ? t('ai.incident.copied') : t('ai.incident.copyReport')}</span>
                    </button>
                  </div>
                  <textarea
                    readOnly
                    rows={8}
                    aria-label={t('ai.incident.reportTextareaAria')}
                    data-allow-text-select="true"
                    className="w-full rounded-lg border border-border bg-bg-secondary p-2 font-mono text-[11px] text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    value={bundle.reportMd}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
