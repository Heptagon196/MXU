import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, FileText, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { sharedIncidentRecorder } from './aiHostBridge';
import type { IncidentRecord, SanitizedExportBundle } from './incidentRecorder';

export function IncidentLogView() {
  const { t } = useTranslation('fgaa');
  const [incidents] = useState<IncidentRecord[]>(() => sharedIncidentRecorder.listIncidents());
  const [selectedId, setSelectedId] = useState<string | null>(incidents[0]?.incidentId ?? null);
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
    <div className="space-y-3 p-1 text-xs">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('ai.incident.emptyTitle')}>
        {incidents.map((inc) => {
          const isSelected = inc.incidentId === selectedId;
          return (
            <button
              key={inc.incidentId}
              type="button"
              aria-pressed={isSelected}
              onClick={() => {
                setSelectedId(inc.incidentId);
                setBundle(null);
              }}
              className={`min-h-[40px] sm:min-h-0 rounded-lg border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                isSelected
                  ? 'border-accent bg-accent/10 text-text-primary'
                  : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover'
              }`}
            >
              <div className="font-medium">
                {inc.firstAnomalyCode} · {formatRecoveryOutcome(inc.recoveryOutcome)}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="font-medium text-text-primary">
                {t('ai.incident.firstAnomaly', {
                  code: selected.firstAnomalyCode,
                  step: selected.firstAnomalyStep,
                })}
              </div>
              <div className="text-text-secondary">
                {t('ai.incident.goalAndOutcome', {
                  goal: selected.targetGoalSummary,
                  outcome: formatRecoveryOutcome(selected.recoveryOutcome),
                })}
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleGenerateReport(selected)}
              className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1.5 text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <FileText className="h-3.5 w-3.5" />
              <span>{t('ai.incident.generateReport')}</span>
            </button>
          </div>

          <ol className="space-y-1 border-t border-border pt-2 list-decimal pl-4 text-text-secondary">
            {selected.timeline.map((ev) => (
              <li key={ev.eventId}>
                <span className="font-medium text-text-primary">
                  [{ev.eventId}] {formatActor(ev.actor)} / {ev.actionId}
                </span>
                : {ev.observed} ({formatEventOutcome(ev.outcome)})
              </li>
            ))}
          </ol>

          {bundle && (
            <div className="space-y-2 border-t border-border pt-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>{t('ai.incident.sanitizedReady')}</span>
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-text-primary hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Copy className="h-3 w-3" />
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
  );
}
