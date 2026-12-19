import { useTranslation } from 'react-i18next';
import type {
  WorkspaceCheckIssue,
  WorkspaceCheckJump,
  WorkspaceCheckReport,
} from './partyWorkspace';

export function FormationWorkspaceCheck({
  report,
  onJump,
}: {
  report: WorkspaceCheckReport;
  onJump(jump: WorkspaceCheckJump): void;
}) {
  const { t } = useTranslation('fgaa');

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
                <button onClick={() => onJump(issue.jump!)}>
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
    </div>
  );
}
