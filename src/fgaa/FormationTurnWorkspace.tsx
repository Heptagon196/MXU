import { useTranslation } from 'react-i18next';
import type { CatalogEntry } from './chaldeaCatalog';
import type { Formation } from './formation';
import type { PartyEditorConfig } from './partyEditorConfig';
import {
  readConditionalBattlePlan,
  validateConditionalBattlePlan,
  type ConditionalInstruction,
} from './conditionalBattle';
import {
  buildMedusaSaberFormation,
  buildMedusaSaberPartyEditorConfig,
} from './medusaFixture';
import type { WorkspaceCheckReport } from './partyWorkspace';

function renderInstructionPreview(
  inst: ConditionalInstruction,
  badIds: Set<string>,
  depth = 0,
): React.ReactNode {
  const isErr = badIds.has(inst.id);
  return (
    <li
      key={inst.id}
      className={isErr ? 'formation-cond-node formation-cond-error' : 'formation-cond-node'}
      style={{ marginLeft: depth * 12 }}
    >
      <code>{inst.type}</code> · <span>{inst.id}</span>
      {inst.type === 'branch' && (
        <ul>
          {inst.cases.map((c) => (
            <li key={c.id}>
              <strong>{c.label ?? c.id}</strong> ({c.actions.length} steps)
              <ul>{c.actions.map((child) => renderInstructionPreview(child, badIds, depth + 1))}</ul>
            </li>
          ))}
          {inst.elseActions && inst.elseActions.length > 0 && (
            <li>
              <strong>else</strong> ({inst.elseActions.length} steps)
              <ul>{inst.elseActions.map((child) => renderInstructionPreview(child, badIds, depth + 1))}</ul>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

export function FormationTurnWorkspace({
  formation,
  partyEditor,
  skillCommand,
  entries,
  report,
  onCommit,
}: {
  formation: Formation;
  partyEditor: PartyEditorConfig;
  skillCommand: string;
  entries: Record<string, CatalogEntry>;
  report: WorkspaceCheckReport;
  onCommit(change: (value: { formation: Formation; partyEditor: PartyEditorConfig }) => void): void;
}) {
  const { t } = useTranslation('fgaa');
  const conditionalState = readConditionalBattlePlan(partyEditor.conditionalBattle);
  const conditionalIssues =
    conditionalState.kind === 'ready'
      ? validateConditionalBattlePlan(conditionalState.value, formation, partyEditor.slots)
      : [];
  const badInstructionIds = new Set(
    conditionalIssues.map((i) => i.instructionId).filter((id): id is string => Boolean(id)),
  );

  const memberLabel = (instanceId: string | undefined, svtId: number | null | undefined, isSupport?: boolean) => {
    if (!instanceId) return t('formation.empty');
    const svtName = svtId ? (entries[`servant:${svtId}`]?.name ?? `ID ${svtId}`) : t('formation.empty');
    return `${svtName} [${instanceId}${isSupport ? ` · ${t('formation.support')}` : ''}]`;
  };

  return (
    <div className="formation-workspace-tab">
      <section className="formation-panel">
        <h2>{t('formation.workspace.turns.title')}</h2>
        {skillCommand ? (
          <p className="formation-muted">
            {t('formation.workspace.turns.skillCmdLabel', { cmd: skillCommand })}
          </p>
        ) : (
          <p className="formation-muted">{t('formation.workspace.turns.skillCmdEmpty')}</p>
        )}
        {report.skillPlanError && (
          <p role="alert" className="formation-warning">
            {report.skillPlanError}
          </p>
        )}
        {report.rosterTimeline && report.rosterTimeline.steps.length > 0 && (
          <>
            <p className="formation-muted">
              {t('formation.workspace.turns.timelineSteps', {
                count: report.rosterTimeline.steps.length,
              })}
            </p>
            {report.rosterTimeline.conflicts.length > 0 && (
              <p role="alert" className="formation-warning">
                {t('formation.workspace.turns.conflictCount', {
                  count: report.rosterTimeline.conflicts.length,
                })}
              </p>
            )}
            <ol className="formation-timeline-list">
              {report.rosterTimeline.steps.map((step) => (
                <li
                  key={step.key}
                  className={
                    step.conflicts.length > 0
                      ? 'formation-timeline-step formation-cond-error'
                      : 'formation-timeline-step'
                  }
                >
                  <strong>
                    W{step.address.wave + 1} T{step.address.turn + 1} #{step.address.actionIndex + 1}
                  </strong>{' '}
                  <code>{step.action.type}</code>{' '}
                  {step.action.type === 'servantSkill' && (
                    <span>
                      {t('formation.workspace.turns.stepActor', {
                        actor: memberLabel(
                          step.actor?.instanceId,
                          step.actor?.svtId,
                          step.actor?.isSupport,
                        ),
                      })}
                    </span>
                  )}
                  {step.action.type === 'orderChange' && (
                    <span>
                      {t('formation.workspace.turns.stepSwap', {
                        front: step.action.starting,
                        sub: step.action.sub,
                      })}
                    </span>
                  )}
                  {step.action.type === 'attack' && step.npActors.length > 0 && (
                    <span>
                      {t('formation.workspace.turns.stepNp', {
                        actors: step.npActors
                          .map((m) => memberLabel(m?.instanceId, m?.svtId, m?.isSupport))
                          .join(', '),
                      })}
                    </span>
                  )}
                  {step.conflicts.length > 0 && (
                    <span className="formation-badge">
                      {step.conflicts.map((c) => c.code).join(', ')}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </>
        )}
      </section>

      <section className="formation-panel">
        <div className="formation-tools">
          <h3>{t('formation.workspace.turns.conditionalTitle')}</h3>
          <button
            onClick={() =>
              onCommit((draft) => {
                const medusaFormation = buildMedusaSaberFormation();
                const medusaEditor = buildMedusaSaberPartyEditorConfig();
                Object.assign(draft.formation, medusaFormation);
                Object.assign(draft.partyEditor, medusaEditor);
              })
            }
          >
            {t('formation.workspace.turns.loadMedusaFixture')}
          </button>
          {partyEditor.conditionalBattle != null && (
            <button
              onClick={() =>
                onCommit((draft) => {
                  draft.partyEditor.conditionalBattle = null;
                })
              }
            >
              {t('formation.workspace.turns.clearConditional')}
            </button>
          )}
        </div>
        {conditionalState.kind === 'absent' && (
          <p className="formation-muted">{t('formation.workspace.turns.conditionalNone')}</p>
        )}
        {(conditionalState.kind === 'unsupported' || conditionalState.kind === 'invalid') && (
          <p role="alert" className="formation-warning">
            {t('formation.workspace.turns.conditionalUnsupported')}
          </p>
        )}
        {conditionalState.kind === 'ready' && (
          <div>
            <p className="formation-muted">
              {t('formation.workspace.turns.conditionalSummary', {
                turns: conditionalState.value.turns.length,
                issues: conditionalIssues.length,
              })}
            </p>
            {conditionalState.value.turns.map((turn) => (
              <div key={turn.id} className="formation-cond-turn">
                <strong>
                  W{turn.wave} T{turn.turn} · {turn.id}
                </strong>
                <ul>
                  {turn.actions.map((inst) => renderInstructionPreview(inst, badInstructionIds))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
