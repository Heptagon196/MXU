import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  AlertTriangle,
  BarChart3,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Play,
  Sparkles,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';
import { sharedIncidentRecorder } from './ai/aiHostBridge';
import {
  BattleRunStatistics,
  buildBattleFailureReviewPrompt,
  extractBattleRunReviewContext,
  resolveRuntimeDisplayName,
} from './BattleRunStatistics';
import { useBattleStore } from './battleStore';
import { readChaldeaConfig } from './chaldeaConfig';
import { NavigationEvidenceImage } from './NavigationEvidenceImage';
import { PauseControl } from './PauseControl';
import type { RuntimeRun } from './runtimeEvents';
import { useShellNavigationStore } from './shellNavigationStore';
import { SupportCaptureNamer } from './SupportCaptureNamer';
import { taskOptionKey } from './taskInterface';

export interface NavigationDiagnosticSummary {
  reasonText: string;
  targetSummary: string | null;
  evidenceSummary: string | null;
  diagnosticJson: string;
}

export function buildNavigationDiagnosticSummary(
  run: RuntimeRun,
  t: TFunction<'fgaa'>,
): NavigationDiagnosticSummary {
  const navigationEvidence =
    typeof run.details?.evidence === 'string' ? run.details.evidence.trim().slice(0, 4096) : '';
  const missingRoute = run.reason === 'navigation_resource_missing';
  const targetEntries = ['region', 'questId', 'phase'].flatMap<[string, string | number]>((key) => {
    const value = run.details?.[key];
    if (typeof value === 'string' && value.trim()) return [[key, value.trim().slice(0, 128)]];
    if (typeof value === 'number') return [[key, value]];
    return [];
  });
  const payload = {
    reason: run.reason,
    ...(navigationEvidence ? { evidence: navigationEvidence } : {}),
    ...(missingRoute ? Object.fromEntries(targetEntries) : {}),
  };

  const regionVal =
    typeof run.details?.region === 'string' && run.details.region.trim()
      ? run.details.region.trim().toUpperCase()
      : null;
  const questIdVal = typeof run.details?.questId === 'number' ? `#${run.details.questId}` : null;
  const phaseVal = typeof run.details?.phase === 'number' ? `P${run.details.phase}` : null;
  const targetParts = [regionVal, questIdVal, phaseVal].filter(Boolean);

  const reasonText = run.reason
    ? t(`runtime.reasons.${run.reason}`, { defaultValue: t('runtime.otherReason') })
    : t('runtime.otherReason');

  const compactEvidence =
    navigationEvidence.length > 96
      ? `${navigationEvidence.slice(0, 96).trimEnd()}…`
      : navigationEvidence || null;

  return {
    reasonText,
    targetSummary: targetParts.length > 0 ? targetParts.join(' / ') : null,
    evidenceSummary: compactEvidence,
    diagnosticJson: JSON.stringify(payload, null, 2),
  };
}

function statusPillClassName(status: RuntimeRun['status']): string {
  switch (status) {
    case 'running':
      return 'bg-accent/15 text-accent';
    case 'paused':
    case 'attention':
      return 'border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
    case 'completed':
      return 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400';
    case 'failed':
      return 'border border-error/30 bg-error/10 text-error';
    case 'stopped':
    default:
      return 'bg-bg-tertiary text-text-secondary';
  }
}

export function RuntimeStatus({
  defaultReportExpanded = false,
}: {
  defaultReportExpanded?: boolean;
} = {}) {
  const { t, i18n } = useTranslation('fgaa');
  const instanceId = useAppStore((state) => state.activeInstanceId);
  const selectedTasks = useAppStore((state) => {
    const inst = state.instances.find((i) => i.id === state.activeInstanceId);
    return inst?.selectedTasks;
  });
  const battleEntries = useBattleStore((state) => state.library.entries);
  const run = useFgaaRuntimeStore((state) => {
    const runs = instanceId ? state.instances[instanceId] : undefined;
    return runs?.[runs.length - 1];
  });

  const [dismissedRunId, setDismissedRunId] = useState<string | null>(null);
  const [reportExpanded, setReportExpanded] = useState(defaultReportExpanded);
  const [copiedDiagnostic, setCopiedDiagnostic] = useState(false);

  const currentRunId = run?.runId ?? null;
  useEffect(() => {
    setReportExpanded(defaultReportExpanded);
    setCopiedDiagnostic(false);
  }, [currentRunId, defaultReportExpanded]);

  const matchedIncident = useMemo(() => {
    if (!currentRunId) return null;
    return (
      sharedIncidentRecorder.listIncidents().find((inc) => inc.runId === currentRunId) ?? null
    );
  }, [currentRunId]);

  if (!run) return null;

  const isActiveRun = run.status === 'running' || run.status === 'paused';
  if (!isActiveRun && dismissedRunId === run.runId) {
    return null;
  }

  const battle =
    run.details?.battle &&
    typeof run.details.battle === 'object' &&
    !Array.isArray(run.details.battle)
      ? (run.details.battle as Record<string, unknown>)
      : undefined;
  const latestCode = run.messages[run.messages.length - 1]?.payload.code;
  const navigating =
    run.status === 'running' &&
    typeof latestCode === 'string' &&
    ['NavigationWaiting', 'NavigationClick', 'NavigationSwipe'].includes(latestCode);
  const failureMessage =
    run.status === 'failed' && typeof run.details?.message === 'string'
      ? run.details.message.trim().slice(0, 4096)
      : '';
  const navigationEvidence =
    typeof run.details?.evidence === 'string' ? run.details.evidence.trim().slice(0, 4096) : '';
  const missingRoute = run.reason === 'navigation_resource_missing';
  const hasNavigationDetails = Boolean(navigationEvidence || missingRoute);
  const locateCompleted = run.mode === 'Navigate' && run.status === 'completed';

  const modeLabel = run.mode ? t(`tasks.modes.${run.mode}`, { defaultValue: run.mode }) : '';
  const displayName = resolveRuntimeDisplayName({
    run,
    battleEntries,
    selectedTasks,
    fallbackLabel: modeLabel || t('runtime.unknownTask'),
  });
  const showModeTag = Boolean(modeLabel && modeLabel !== displayName);

  const failedRunsCount =
    battle && typeof battle.withdraws === 'number' && Number.isFinite(battle.withdraws)
      ? battle.withdraws
      : battle && typeof battle.failedRuns === 'number' && Number.isFinite(battle.failedRuns)
        ? battle.failedRuns
        : 0;
  const hasAnomaly =
    run.status === 'failed' ||
    run.status === 'attention' ||
    failedRunsCount > 0 ||
    Boolean(matchedIncident?.isFault);

  const hasReportDetails = Boolean(
    battle || failureMessage || hasNavigationDetails || run.messages.length > 0,
  );

  const navSummary = hasNavigationDetails ? buildNavigationDiagnosticSummary(run, t) : null;

  const handleOpenAiReview = () => {
    const ctx = extractBattleRunReviewContext({
      battle: battle ?? {},
      run,
      configName: displayName,
      incident: matchedIncident,
      language: i18n.language,
    });
    const prompt = buildBattleFailureReviewPrompt(ctx);
    useShellNavigationStore.getState().openAiWithPrompt(prompt, { autoSend: true });
  };

  const handleCopyDiagnosticJson = async () => {
    if (!navSummary) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(navSummary.diagnosticJson);
        setCopiedDiagnostic(true);
        toast.success(t('runtimeExtra.diagnosticCopied'));
        window.setTimeout(() => setCopiedDiagnostic(false), 2000);
      } else {
        toast.error(t('runtimeExtra.diagnosticCopyFailed'));
      }
    } catch {
      toast.error(t('runtimeExtra.diagnosticCopyFailed'));
    }
  };

  const handleStartFarmingAfterLocate = () => {
    if (!instanceId) return;
    const app = useAppStore.getState();
    const inst = app.instances.find((i) => i.id === instanceId);
    if (!inst) return;
    const targetQuestId = typeof run.details?.questId === 'number' ? run.details.questId : null;
    const libraryEntries = useBattleStore.getState().library.entries;
    const matchedParty =
      (targetQuestId
        ? libraryEntries.find((entry) => {
            const c = readChaldeaConfig(entry.data);
            return c.kind === 'ready' && c.value.quest?.id === targetQuestId;
          })
        : null) ??
      libraryEntries.find((e) => e.id === useBattleStore.getState().selectedId) ??
      libraryEntries[0] ??
      null;

    let battleTaskId = inst.selectedTasks.find((tk) => tk.taskName === 'FGAA.Battle')?.id;
    if (!battleTaskId) {
      const taskDef = app.projectInterface?.task.find((item) => item.name === 'FGAA.Battle');
      const added = app.addTaskToInstance(instanceId, taskDef ?? { name: 'FGAA.Battle' });
      battleTaskId = added?.id;
    }
    if (battleTaskId) {
      if (matchedParty) {
        app.setTaskOptionValue(instanceId, battleTaskId, taskOptionKey('Battle', 'battle_config'), {
          type: 'select',
          caseName: matchedParty.id,
        });
      }
      app.setTaskOptionValue(instanceId, battleTaskId, taskOptionKey('Battle', 'navigate_quest'), {
        type: 'switch',
        value: false,
      });
    }
    toast.success(t('questPicker.startFarmingReadyToast'));
  };

  return (
    <section
      aria-label={t('runtime.title')}
      data-testid="fgaa-runtime-status"
      className="shrink-0 border-b border-border bg-bg-secondary px-3 py-1.5 text-sm"
    >
      {/* Compact single-line status bar */}
      <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span
          className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-semibold ${statusPillClassName(run.status)}`}
        >
          {t(`runtime.states.${run.status}`)}
        </span>

        <span
          data-testid="runtime-status-display-name"
          title={displayName}
          className="min-w-0 max-w-[14rem] truncate text-xs sm:text-sm font-medium text-text-primary"
        >
          {displayName}
        </span>

        {showModeTag && (
          <span className="shrink-0 rounded-full bg-bg-tertiary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
            {modeLabel}
          </span>
        )}

        {battle && typeof battle.runs === 'number' && (
          <span className="shrink-0 font-mono text-xs tabular-nums text-text-secondary">
            {t('runtime.runs', { count: battle.runs })}
          </span>
        )}

        {navigating && (
          <span className="min-w-0 truncate text-xs text-text-secondary">
            {t(`runtime.messageCodes.${latestCode}`)}
          </span>
        )}

        {!navigating && run.reason && (
          <span className="min-w-0 max-w-[20rem] truncate text-xs text-text-secondary">
            {t(`runtime.reasons.${run.reason}`, { defaultValue: t('runtime.otherReason') })}
          </span>
        )}

        {run.incomplete && (
          <span className="shrink-0 text-xs text-warning">{t('runtime.incomplete')}</span>
        )}

        {instanceId && <PauseControl key={run.runId} instanceId={instanceId} run={run} />}

        {locateCompleted && (
          <button
            type="button"
            data-testid="runtime-post-locate-start-farming-btn"
            onClick={handleStartFarmingAfterLocate}
            className="inline-flex min-h-[36px] sm:min-h-[28px] items-center gap-1.5 rounded-lg accent-action px-2.5 py-1 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t('questPicker.startFarmingDirectly')}</span>
          </button>
        )}

        {/* Prominent AI review entry right on the compact bar when an anomaly/failure occurs */}
        {hasAnomaly && (
          <button
            type="button"
            data-testid="runtime-status-ai-review-btn"
            onClick={handleOpenAiReview}
            className="inline-flex min-h-[36px] sm:min-h-[28px] shrink-0 items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-700 dark:text-amber-300 transition-colors hover:bg-amber-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t('runtimeExtra.aiReviewShort')}</span>
          </button>
        )}

        {/* Right-aligned report toggle + dismiss button */}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {hasReportDetails && (
            <button
              type="button"
              data-testid="runtime-report-toggle-btn"
              aria-expanded={reportExpanded}
              aria-controls="runtime-run-report-panel"
              onClick={() => setReportExpanded((prev) => !prev)}
              className="inline-flex min-h-[36px] sm:min-h-[28px] items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <BarChart3 className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
              <span>
                {reportExpanded ? t('runtimeExtra.hideReport') : t('runtimeExtra.viewReport')}
              </span>
              {reportExpanded ? (
                <ChevronUp className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
              )}
            </button>
          )}
          {!isActiveRun && (
            <button
              type="button"
              data-testid="runtime-status-dismiss-btn"
              aria-label={t('runtimeExtra.dismissAria')}
              title={t('runtimeExtra.dismissAria')}
              onClick={() => setDismissedRunId(run.runId)}
              className="inline-flex h-9 w-9 sm:h-7 sm:w-7 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Support capture naming flow stays immediately actionable when triggered */}
      {run.reason === 'support_images_extracted' &&
        typeof run.details?.supportImageSession === 'string' && (
          <div className="mt-2">
            <SupportCaptureNamer
              key={run.details.supportImageSession}
              session={run.details.supportImageSession}
            />
          </div>
        )}

      {/* Unified collapsible run report panel (stats + flame bar + AI actions + diagnostics + logs) */}
      {reportExpanded && hasReportDetails && (
        <div
          id="runtime-run-report-panel"
          data-testid="runtime-run-report-panel"
          aria-label={t('runtimeExtra.reportPanelAria')}
          className="mt-2 max-h-[55vh] space-y-3 overflow-y-auto rounded-xl border border-border bg-bg-primary p-3"
        >
          {battle && (
            <BattleRunStatistics
              key={run.runId}
              value={battle}
              run={run}
              configName={displayName}
              embeddedInReport
            />
          )}

          {failureMessage && (
            <div
              role="alert"
              className="rounded-xl border border-error/30 bg-error/10 p-2.5 text-xs text-error"
            >
              <div className="mb-1 flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t('runtimeExtra.errorDetailsTitle')}</span>
              </div>
              <p className="max-h-36 overflow-auto whitespace-pre-wrap break-all select-text">
                {failureMessage}
              </p>
            </div>
          )}

          {navSummary && (
            <div
              data-testid="runtime-navigation-diagnostic-summary"
              className="space-y-2 rounded-xl border border-border bg-bg-secondary/60 p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-text-primary">
                  {t('runtimeExtra.navSummaryTitle')}
                </span>
                <button
                  type="button"
                  data-testid="runtime-copy-nav-diagnostic-btn"
                  onClick={() => void handleCopyDiagnosticJson()}
                  className="inline-flex min-h-[36px] sm:min-h-[28px] items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {copiedDiagnostic ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
                  )}
                  <span>
                    {copiedDiagnostic
                      ? t('runtimeExtra.diagnosticCopied')
                      : t('runtimeExtra.copyDiagnosticJson')}
                  </span>
                </button>
              </div>
              <p className="text-text-primary">{navSummary.reasonText}</p>
              {navSummary.targetSummary && (
                <p className="font-mono text-[11px] text-text-secondary">
                  {t('runtimeExtra.navTargetSummary', { target: navSummary.targetSummary })}
                </p>
              )}
              {navSummary.evidenceSummary && (
                <p className="truncate text-[11px] text-text-muted">
                  {t('runtimeExtra.navEvidenceSummary', { evidence: navSummary.evidenceSummary })}
                </p>
              )}
              {typeof run.details?.navigationImage === 'string' &&
              /^[a-f0-9]{64}$/.test(run.details.navigationImage) ? (
                <NavigationEvidenceImage
                  key={`${run.runId}-${run.details.navigationImage}`}
                  hash={run.details.navigationImage}
                />
              ) : run.details?.navigationImageUnavailable === true ? (
                <p className="text-text-muted">{t('runtime.navigationImageUnavailable')}</p>
              ) : null}
            </div>
          )}

          {run.messages.length > 0 && (
            <details className="rounded-xl border border-border/70 bg-bg-secondary/40 px-3 py-2 text-xs">
              <summary className="cursor-pointer font-medium text-text-secondary">
                {t('runtime.messages', { count: run.messages.length })}
              </summary>
              <ol className="mt-1.5 max-h-36 overflow-auto text-text-secondary">
                {run.messages.map((event) => (
                  <li key={event.sequence} className="py-1">
                    {t(`runtime.messageCodes.${String(event.payload.code)}`, {
                      ...Object.fromEntries(
                        Object.entries(event.payload)
                          .filter(([key]) =>
                            [
                              'minutes',
                              'durationMs',
                              'runs',
                              'refills',
                              'ceDrops',
                              'cards',
                              'nps',
                              'party',
                              'servant',
                              'slot',
                            ].includes(key),
                          )
                          .map(([key, value]) => [
                            key,
                            Array.isArray(value) ? value.join(', ') : (value ?? '—'),
                          ]),
                      ),
                      defaultValue: t('runtime.unknownMessage'),
                    })}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
