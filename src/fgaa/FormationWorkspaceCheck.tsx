import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  runLinearPlanOnKernel,
  runMedusaConditionalBranchesOnKernel,
  type LinearDriverResult,
  type MedusaBranchKernelReport,
} from './laplace/battleIrDriver';
import { chaldeaBuildBattleBundle } from './laplace/laplaceWorkerClient';
import { useBattleSessionStore } from './laplace/useBattleSessionStore';
import type { Formation } from './formation';
import type { ChaldeaRegion } from './chaldeaConfig';
import type { ConditionalBattlePlan } from './conditionalBattle';
import type { BattleQuestRef } from './laplace/types';
import type { CounterexampleHighlight } from './laplace/useBattleSessionStore';
import type { PartyEditorConfig } from './partyEditorConfig';
import type {
  WorkspaceCheckIssue,
  WorkspaceCheckJump,
  WorkspaceCheckReport,
} from './partyWorkspace';
import { StressTestPanel } from './StressTestPanel';

export function FormationWorkspaceCheck({
  report,
  onJump,
  formation,
  partyEditor,
  skillCommand,
  region = 'cn',
  questRef,
  planId = 'formation-draft',
  chaldeaDataVersion = 0,
  onReplayCounterexample,
  onApplyConditionalBattle,
}: {
  report: WorkspaceCheckReport;
  onJump(jump: WorkspaceCheckJump): void;
  formation?: Formation;
  partyEditor?: PartyEditorConfig | null;
  skillCommand?: string;
  region?: ChaldeaRegion;
  questRef?: BattleQuestRef | null;
  planId?: string;
  chaldeaDataVersion?: string | number;
  onReplayCounterexample?: (highlight: CounterexampleHighlight) => void;
  onApplyConditionalBattle?: (nextPlan: ConditionalBattlePlan) => void;
}) {
  const { t } = useTranslation('fgaa');
  const sessionStore = useBattleSessionStore();
  const [simBusy, setSimBusy] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [linearResult, setLinearResult] = useState<LinearDriverResult | null>(null);
  const [medusaReports, setMedusaReports] = useState<MedusaBranchKernelReport[] | null>(null);

  const runHeadlessCheck = async () => {
    if (!formation) return;
    setSimBusy(true);
    setSimError(null);
    try {
      const effectiveQuest = questRef ?? sessionStore.questRef ?? { questId: 93000001, phase: 3 };
      const bundle =
        sessionStore.bundle ??
        (await chaldeaBuildBattleBundle({
          region,
          formation,
          questRef: effectiveQuest,
        }));
      if (skillCommand && skillCommand.trim()) {
        const res = await runLinearPlanOnKernel({
          bundle,
          formation,
          command: skillCommand,
        });
        setLinearResult(res);
        sessionStore.hydrateExternalSnapshot({
          sessionId: res.sessionId,
          snapshot: res.finalSnapshot,
          formation,
          questRef: effectiveQuest,
          region,
        });
      } else {
        const reps = await runMedusaConditionalBranchesOnKernel({ bundle });
        setMedusaReports(reps);
      }
    } catch (reason) {
      setSimError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSimBusy(false);
    }
  };

  const renderSection = (title: string, items: WorkspaceCheckIssue[], isAlert: boolean) => (
    <section className="formation-panel">
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="formation-muted">{t('formation.workspace.check.allClear')}</p>
      ) : (
        <ul className="formation-check-list" role={isAlert ? 'alert' : undefined}>
          {items.map((issue, index) => (
            <li key={`${issue.code}:${index}`} className="formation-ce-item">
              <span>
                <strong>{issue.code}</strong>
                {issue.detail && <span className="formation-muted"> · {issue.detail}</span>}
              </span>
              {issue.jump && (
                <button type="button" onClick={() => onJump(issue.jump!)}>
                  {t('formation.workspace.check.jumpToIssue')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  return (
    <div className="formation-workspace-tab" aria-label={t('formation.workspace.check.title')}>
      <section className="formation-panel">
        <h2>{t('formation.workspace.check.title')}</h2>
        <p className="formation-muted">
          {report.cost.limit !== null
            ? t('formation.cost.withLimit', {
                total: report.cost.knownTotal,
                limit: report.cost.limit,
              })
            : t('formation.cost.knownTotal', { total: report.cost.knownTotal })}
          {' · '}
          {t('formation.cost.supportExcluded', { slot: report.cost.excludedSupportSlot + 1 })}
        </p>
        {report.runtimeGuard.hostRuntimeReady && report.blocking.length === 0 && (
          <p role="status" className="formation-ready-badge">
            {t('formation.workspace.check.hostRuntimeReady')}
          </p>
        )}
        {report.liveCapabilityCheck && (
          <p
            className={
              report.liveCapabilityCheck.supported ? 'formation-muted' : 'formation-warning'
            }
          >
            {report.liveCapabilityCheck.supported
              ? t('formation.workspace.check.liveCapabilitiesOk')
              : t('formation.workspace.check.liveCapabilitiesMissing', {
                  count: report.liveCapabilityCheck.unsupportedConditions.length,
                })}
          </p>
        )}
      </section>

      {renderSection(
        t('formation.workspace.check.blockingTitle', { count: report.blocking.length }),
        report.blocking,
        true,
      )}
      {renderSection(
        t('formation.workspace.check.simulationGapsTitle', { count: report.simulationGaps.length }),
        report.simulationGaps,
        false,
      )}
      {renderSection(
        t('formation.workspace.check.warningsTitle', { count: report.warnings.length }),
        report.warnings,
        false,
      )}

      {formation && (
        <StressTestPanel
          planId={planId}
          formation={formation}
          partyEditor={partyEditor}
          skillCommand={skillCommand}
          region={region}
          questRef={questRef}
          chaldeaDataVersion={chaldeaDataVersion}
          onReplayCounterexample={onReplayCounterexample}
          onApplyConditionalBattle={onApplyConditionalBattle}
        />
      )}

      {formation && (
        <section className="formation-panel" data-testid="workspace-check-kernel-section">
          <h3>{t('laplace.cond.kernelSimTitle')}</h3>
          <button type="button" disabled={simBusy} onClick={() => void runHeadlessCheck()}>
            {simBusy ? t('laplace.cond.running') : t('laplace.cond.runBranchSim')}
          </button>
          {simError && (
            <p role="alert" className="formation-warning">
              {simError}
            </p>
          )}
          {linearResult && (
            <div className="formation-muted" role="status">
              {linearResult.won ? 'Battle Win' : linearResult.failed ? 'Failed' : 'Completed'} ·{' '}
              {linearResult.stepsExecuted} steps ·{' '}
              {linearResult.waveSummaries
                .map((w) => `W${w.wave}T${w.turn}: ${w.lowDamage.toLocaleString()} DMG / +${w.npGain.toFixed(1)}% NP`)
                .join(' | ')}
            </div>
          )}
          {medusaReports && (
            <ul className="formation-diff-list">
              {medusaReports.map((r) => (
                <li key={r.scenarioId}>
                  <strong>{r.label}</strong>: DMG {r.result.lowDamage.toLocaleString()} · NP +{r.result.npGain.toFixed(2)}%
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
