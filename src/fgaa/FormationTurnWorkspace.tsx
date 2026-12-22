import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { GitBranch, Layers, Swords } from 'lucide-react';
import type { CatalogEntry } from './chaldeaCatalog';
import { formatInstructionReadable } from './conditionalBattleEditor';
import { summarizeConditionalBattle } from './conditionalBattleSummary';
import { FgoAssetImage } from './FgoAssetImage';
import type { Formation } from './formation';
import { partyEditorConfigKey, type PartyEditorConfig } from './partyEditorConfig';
import type { WorkspaceCheckReport } from './partyWorkspace';

export function FormationTurnWorkspace({
  partyEditor,
  skillCommand,
  entries,
  report,
  onOpenBattleStage,
}: {
  formation?: Formation;
  partyEditor: PartyEditorConfig;
  skillCommand: string;
  entries: Record<string, CatalogEntry>;
  report: WorkspaceCheckReport;
  onOpenBattleStage?: () => void;
}) {
  const { t } = useTranslation('fgaa');

  const condSummary = useMemo(
    () => summarizeConditionalBattle({ [partyEditorConfigKey]: partyEditor }),
    [partyEditor],
  );

  const memberLabel = (
    instanceId: string | undefined | null,
    svtId?: number | null,
    isSupport?: boolean,
  ) => {
    if (!instanceId) return t('formation.empty');
    const svtName = svtId ? (entries[`servant:${svtId}`]?.name ?? `ID ${svtId}`) : t('formation.empty');
    return `${svtName} [${instanceId}${isSupport ? ` · ${t('formation.support')}` : ''}]`;
  };

  return (
    <div className="formation-workspace-tab">
      <section className="formation-panel">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>{t('formation.workspace.turns.title')}</h2>
          {onOpenBattleStage && (
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-lg accent-action px-3 py-1.5 text-xs font-semibold"
              onClick={onOpenBattleStage}
            >
              <Swords size={14} />
              <span>{t('skill.battleOpenInParty')}</span>
            </button>
          )}
        </div>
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
                  {step.actor?.svtId && entries[`servant:${step.actor.svtId}`]?.icon && (
                    <FgoAssetImage
                      src={entries[`servant:${step.actor.svtId}`]?.icon}
                      className="fgo-mini-avatar"
                    />
                  )}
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

      {condSummary.turnCount > 0 && (
        <section className="rounded-2xl border border-border bg-bg-primary p-3.5 sm:p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <GitBranch size={15} className="text-accent shrink-0" />
              <h3 className="text-sm font-semibold text-text-primary">
                {t('conditionalBattle.buttons.flowControl')}
              </h3>
              {condSummary.branchCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-accent/40 bg-accent-light px-2 py-0.5 text-[11px] font-medium text-accent">
                  <GitBranch size={11} />
                  {t('conditionalBattle.library.flowBadge', { count: condSummary.branchCount })}
                </span>
              )}
              {condSummary.totalCardPicks > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-secondary px-2 py-0.5 text-[11px] font-medium text-text-secondary">
                  <Layers size={11} />
                  {t('conditionalBattle.library.cardPickBadge', {
                    count: condSummary.totalCardPicks,
                  })}
                </span>
              )}
            </div>
            {onOpenBattleStage && (
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs font-medium text-text-primary hover:bg-bg-hover"
                onClick={onOpenBattleStage}
              >
                <Swords size={13} />
                <span>{t('skill.battleOpenInParty')}</span>
              </button>
            )}
          </div>
          <div className="space-y-1.5">
            {Array.from(condSummary.turnsByWaveTurn.values()).map((meta) => (
              <div
                key={`${meta.turn.wave}:${meta.turn.turn}`}
                className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border/70 bg-bg-secondary/60 px-2.5 py-1.5 text-xs"
              >
                <span className="rounded-md bg-accent-light px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent">
                  {t('conditionalBattle.turnTag', {
                    wave: meta.turn.wave,
                    turn: meta.turn.turn,
                  })}
                </span>
                {meta.turn.actions.slice(0, 6).map((inst) => (
                  <span
                    key={inst.id}
                    className="rounded-md border border-border bg-bg-primary px-1.5 py-0.5 text-[11px] text-text-secondary"
                  >
                    {formatInstructionReadable(inst, { t })}
                  </span>
                ))}
                {(meta.turn.merges?.length ?? 0) > 0 && (
                  <span className="rounded-md border border-accent/35 bg-accent-light/60 px-1.5 py-0.5 text-[11px] text-accent">
                    {t('conditionalBattle.router.convergeRowBadge')} ×{meta.turn.merges?.length}
                  </span>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
