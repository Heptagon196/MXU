import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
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

const KNOWN_SKILL_PLAN_ERROR_KEYS = new Set([
  'commandTooLong',
  'incompleteCommand',
  'invalidSlot',
  'incompleteTarget',
  'invalidTarget',
  'invalidAttack',
]);

export function formatSkillPlanError(error: string, t: TFunction<'fgaa'>): string {
  if (error.startsWith('unknownCommand:')) {
    const token = error.slice('unknownCommand:'.length);
    return t('formation.workspace.turns.skillPlanErrors.unknownCommand', { token });
  }
  if (KNOWN_SKILL_PLAN_ERROR_KEYS.has(error)) {
    return t(`formation.workspace.turns.skillPlanErrors.${error}`);
  }
  return error;
}

export function formatWorkspaceIssueTitle(
  issue: Pick<WorkspaceCheckIssue, 'code'>,
  t: TFunction<'fgaa'>,
): string {
  if (issue.code.startsWith('cost_unknown:')) {
    const reason = issue.code.slice('cost_unknown:'.length);
    const reasonLabel = t(`formation.cost.reasons.${reason}`, { defaultValue: '' });
    const base = t('formation.workspace.check.issueCodes.cost_unknown');
    return reasonLabel ? `${base}（${reasonLabel}）` : base;
  }
  return t(`formation.workspace.check.issueCodes.${issue.code}`, {
    defaultValue: issue.code,
  });
}

function formatGuardReason(raw: string, t: TFunction<'fgaa'>): string {
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const prefix = raw.slice(0, colonIdx);
    const suffix = raw.slice(colonIdx + 1);
    const prefixText = t(`formation.workspace.check.guardReasons.${prefix}`, {
      defaultValue: prefix,
    });
    const suffixIssue = t(`formation.workspace.check.issueCodes.${suffix}`, {
      defaultValue: '',
    });
    return suffixIssue ? `${prefixText}：${suffixIssue}` : `${prefixText}（${suffix}）`;
  }
  return t(`formation.workspace.check.guardReasons.${raw}`, { defaultValue: raw });
}

export function formatWorkspaceIssueDetail(
  issue: Pick<WorkspaceCheckIssue, 'code' | 'detail'>,
  t: TFunction<'fgaa'>,
): string | null {
  const detail = issue.detail?.trim();
  if (!detail) return null;

  if (issue.code === 'party_cost_over_limit') {
    return t('formation.cost.overLimit', { overflow: detail });
  }

  if (issue.code === 'invalid_skill_command') {
    return formatSkillPlanError(detail, t);
  }

  if (issue.code === 'runtime_unsupported_guard') {
    return detail
      .split(',')
      .map((part) => formatGuardReason(part.trim(), t))
      .filter(Boolean)
      .join('；');
  }

  const waveTurnStep = /^W(\d+)\s+T(\d+)\s+#(\d+)$/.exec(detail);
  if (waveTurnStep) {
    return t('formation.workspace.turns.stepHeader', {
      wave: Number(waveTurnStep[1]),
      turn: Number(waveTurnStep[2]),
      step: Number(waveTurnStep[3]),
    });
  }

  const slotOnly = /^slot\s+(\d+)$/i.exec(detail);
  if (slotOnly) {
    return t('formation.position', { number: Number(slotOnly[1]) });
  }

  const costUnknownDetail = /^slot\s+(\d+)\s*·\s*(servant|craftEssence|mysticCode|commandCode)\s+#(\d+)$/i.exec(
    detail,
  );
  if (costUnknownDetail) {
    const slotNum = Number(costUnknownDetail[1]);
    const kindKey = costUnknownDetail[2];
    return `${t('formation.position', { number: slotNum })} · ${t(`catalog.kinds.${kindKey}`, {
      defaultValue: kindKey,
    })}`;
  }

  return detail;
}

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

  const renderSection = (title: string, items: WorkspaceCheckIssue[], isAlert: boolean) => (
    <section className="formation-panel">
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="formation-muted">{t('formation.workspace.check.allClear')}</p>
      ) : (
        <ul className="formation-check-list" role={isAlert ? 'alert' : undefined}>
          {items.map((issue, index) => {
            const titleText = formatWorkspaceIssueTitle(issue, t);
            const detailText = formatWorkspaceIssueDetail(issue, t);
            return (
              <li key={`${issue.code}:${index}`} className="formation-ce-item">
                <span>
                  <strong>{titleText}</strong>
                  {detailText && <span className="formation-muted"> · {detailText}</span>}
                </span>
                {issue.jump && (
                  <button type="button" onClick={() => onJump(issue.jump!)}>
                    {t('formation.workspace.check.jumpToIssue')}
                  </button>
                )}
              </li>
            );
          })}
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
    </div>
  );
}
