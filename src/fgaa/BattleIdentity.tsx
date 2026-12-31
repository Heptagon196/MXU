import { useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  GitBranch,
  Layers,
  Swords,
  Terminal,
} from 'lucide-react';
import { formInputClass } from '@/components/FormControls';
import type { FgaConfig } from './battleLibrary';
import { summarizeConditionalBattle } from './conditionalBattleSummary';
import { parseCommand, actionCommand, type Action, type SkillPlan } from './skillPlan';
import './battlePreferences.css';

export interface SkillCommandSummaryStats {
  waves: number;
  turns: number;
  skills: number;
  servantSkills: number;
  masterSkills: number;
  nps: number;
  orderChanges: number;
  commandSpells: number;
  totalActions: number;
}

export function summarizeSkillPlan(plan: SkillPlan): SkillCommandSummaryStats {
  let effectiveWaves = plan.length;
  while (
    effectiveWaves > 0 &&
    plan[effectiveWaves - 1].every((turn) => turn.length === 0)
  ) {
    effectiveWaves -= 1;
  }

  let turns = 0;
  let servantSkills = 0;
  let masterSkills = 0;
  let nps = 0;
  let orderChanges = 0;
  let commandSpells = 0;
  let totalActions = 0;

  for (let wi = 0; wi < effectiveWaves; wi += 1) {
    const wave = plan[wi];
    for (const turn of wave) {
      if (turn.length > 0) {
        turns += 1;
      }
      for (const action of turn) {
        totalActions += 1;
        switch (action.type) {
          case 'servantSkill':
            servantSkills += 1;
            break;
          case 'masterSkill':
            masterSkills += 1;
            break;
          case 'attack':
            nps += action.nps.length;
            break;
          case 'orderChange':
            orderChanges += 1;
            break;
          case 'commandSpell':
            commandSpells += 1;
            break;
          case 'enemyTarget':
            break;
        }
      }
    }
  }

  return {
    waves: effectiveWaves,
    turns: Math.max(turns, effectiveWaves),
    skills: servantSkills + masterSkills,
    servantSkills,
    masterSkills,
    nps,
    orderChanges,
    commandSpells,
    totalActions,
  };
}

export function summarizeSkillCommand(command: string): SkillCommandSummaryStats | null {
  if (!command.trim()) return null;
  try {
    const plan = parseCommand(command);
    const stats = summarizeSkillPlan(plan);
    return stats.totalActions > 0 ? stats : null;
  } catch {
    return null;
  }
}

export function formatSkillCommandSummary(
  commandOrPlan: string | SkillPlan,
  t: TFunction<'fgaa'>,
): string | null {
  const stats =
    typeof commandOrPlan === 'string'
      ? summarizeSkillCommand(commandOrPlan)
      : summarizeSkillPlan(commandOrPlan);
  if (!stats || stats.totalActions === 0) return null;

  const parts: string[] = [t('battleIdentity.wavesCount', { count: stats.waves })];
  if (stats.turns > stats.waves) {
    parts.push(t('battleIdentity.turnsCount', { count: stats.turns }));
  }
  parts.push(t('battleIdentity.skillsCount', { count: stats.skills }));
  parts.push(t('battleIdentity.npsCount', { count: stats.nps }));
  if (stats.orderChanges > 0) {
    parts.push(t('battleIdentity.orderChangeTag'));
  }
  if (stats.commandSpells > 0) {
    parts.push(t('battleIdentity.commandSpellTag'));
  }
  return parts.join(' · ');
}

const color = (action: Action) =>
  action.type === 'servantSkill'
    ? ['#c62828', '#0277bd', '#f57f17'][Math.floor('abcdefghi'.indexOf(action.skill) / 3)]
    : action.type === 'masterSkill'
      ? '#006064'
      : action.type === 'attack'
        ? '#3498db'
        : '#616161';

function Summary({
  command,
  conditionalTurnCount = 0,
}: {
  command: string;
  conditionalTurnCount?: number;
}) {
  const { t } = useTranslation('fgaa');
  if (!command.trim()) {
    return (
      <span className="fga-config-value">
        {conditionalTurnCount > 0
          ? t('conditionalBattle.library.onlyConditionalHint', { turns: conditionalTurnCount })
          : t('noCommand')}
      </span>
    );
  }
  try {
    const plan = parseCommand(command);
    const readableSummary = formatSkillCommandSummary(plan, t);
    return (
      <span className="mt-0.5 flex flex-col gap-1.5">
        {readableSummary && (
          <span
            className="text-xs font-medium text-text-primary"
            data-testid="battle-identity-readable-summary"
          >
            {readableSummary}
          </span>
        )}
        <span className="fga-config-tokens" data-testid="battle-identity-tokens">
          {plan.map((wave, wi) =>
            wave.map((turn, ti) => (
              <span className="fga-config-turn" key={`${wi}:${ti}`}>
                {(wi > 0 || ti > 0) && (
                  <span className="fga-config-separator">{ti === 0 ? '#' : ','}</span>
                )}
                {turn.map((action, ai) => (
                  <span className="fga-config-token" style={{ background: color(action) }} key={ai}>
                    {actionCommand(action)}
                  </span>
                ))}
              </span>
            )),
          )}
        </span>
      </span>
    );
  } catch {
    return <span className="fga-config-raw">{command}</span>;
  }
}

function InlineFieldEditor({
  field,
  label,
  draft,
  error,
  multiline = false,
  onChangeDraft,
  onCancel,
  onApply,
}: {
  field: string;
  label: string;
  draft: string;
  error: boolean;
  multiline?: boolean;
  onChangeDraft: (val: string) => void;
  onCancel: () => void;
  onApply: () => void;
}) {
  const { t } = useTranslation('fgaa');
  return (
    <form
      className="fga-config-text-editor"
      onSubmit={(e) => {
        e.preventDefault();
        onApply();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onCancel();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <label>
        {label}
        {multiline ? (
          <textarea
            className={formInputClass}
            autoFocus
            value={draft}
            onChange={(e) => onChangeDraft(e.target.value)}
            rows={4}
          />
        ) : (
          <input
            className={formInputClass}
            autoFocus
            value={draft}
            onChange={(e) => onChangeDraft(e.target.value)}
          />
        )}
      </label>
      {error && (
        <p role="alert">
          {t(
            field === 'autoskill_name' ? 'preferences.nameRequired' : 'preferences.commandInvalid',
          )}
        </p>
      )}
      <div>
        <button type="button" onClick={onCancel}>
          {t('skill.cancel')}
        </button>
        <button type="submit">{t('preferences.confirm')}</button>
      </div>
    </form>
  );
}

/** Step 3: Skill Flow & Raw Script Card */
export function BattleSkillCard({
  data,
  onChanged,
  onOpenSkills,
  stepNumber,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
  onOpenSkills(): void;
  stepNumber?: number;
}) {
  const { t } = useTranslation('fgaa');
  const [editingCmd, setEditingCmd] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState(false);
  const cond = useMemo(() => summarizeConditionalBattle(data), [data]);
  const hasActiveCond = cond.state === 'ready' && cond.turnCount > 0;
  const isCondBroken = cond.state === 'invalid' || cond.state === 'unsupported';
  const showCondStatusStrip = cond.state !== 'absent' && (hasActiveCond || isCondBroken);

  const openCmdEditor = () => {
    setDraft(String(data.autoskill_cmd ?? ''));
    setError(false);
    setEditingCmd(true);
  };

  const applyCmd = () => {
    if (draft !== String(data.autoskill_cmd ?? '')) {
      try {
        parseCommand(draft);
      } catch {
        setError(true);
        return;
      }
    }
    onChanged({ autoskill_cmd: draft });
    setEditingCmd(false);
  };

  return (
    <section
      className="fga-config-card fga-skill-hero"
      aria-label={t('skill.title')}
      data-testid="battle-skill-section"
    >
      {editingCmd ? (
        <InlineFieldEditor
          field="autoskill_cmd"
          label={t('skill.title')}
          draft={draft}
          error={error}
          multiline
          onChangeDraft={setDraft}
          onCancel={() => setEditingCmd(false)}
          onApply={applyCmd}
        />
      ) : (
        <div>
          <button
            type="button"
            className="fga-config-preference"
            aria-label={t('skill.open')}
            onClick={onOpenSkills}
          >
            <span className="fga-skill-hero-head">
              {stepNumber !== undefined ? (
                <span
                  aria-hidden="true"
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/15 font-mono text-[11px] font-bold text-accent"
                >
                  {stepNumber}
                </span>
              ) : (
                <span className="fga-skill-hero-badge" aria-hidden="true">
                  <Swords size={15} />
                </span>
              )}
              <span className="fga-config-label">{t('skill.title')}</span>
              <span className="fga-skill-hero-cta">
                {t('skill.open')}
                <ChevronRight size={14} aria-hidden="true" />
              </span>
            </span>
            <Summary
              command={String(data.autoskill_cmd ?? '')}
              conditionalTurnCount={hasActiveCond ? cond.turnCount : 0}
            />
            {showCondStatusStrip && (
              <span
                className="mt-1.5 flex flex-wrap items-center gap-1.5"
                data-testid="battle-identity-conditional-status"
              >
                {hasActiveCond ? (
                  <>
                    {cond.turnKeys.slice(0, 4).map((turnKey, idx) => (
                      <span
                        key={`${turnKey}-${idx}`}
                        className="inline-flex items-center rounded-md border border-border bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] font-medium text-text-primary"
                      >
                        {turnKey}
                      </span>
                    ))}
                    {cond.turnKeys.length > 4 && (
                      <span className="inline-flex items-center rounded-md border border-border bg-bg-tertiary px-1.5 py-0.5 font-mono text-[11px] font-medium text-text-secondary">
                        +{cond.turnKeys.length - 4}
                      </span>
                    )}
                    {cond.hasFlowControl && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
                        <GitBranch size={11} className="shrink-0" aria-hidden="true" />
                        <span>
                          {t('conditionalBattle.library.flowBadge', {
                            count: cond.branchCount,
                          })}
                        </span>
                      </span>
                    )}
                    {cond.hasCardPick && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
                        <Layers size={11} className="shrink-0" aria-hidden="true" />
                        <span>
                          {t('conditionalBattle.library.cardPickBadge', {
                            count: cond.totalCardPicks,
                          })}
                        </span>
                      </span>
                    )}
                    {cond.errorCount > 0 ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-error/35 bg-error/10 px-2 py-0.5 text-[11px] font-medium text-error">
                        <AlertCircle size={11} className="shrink-0" aria-hidden="true" />
                        <span>
                          {t('conditionalBattle.status.issuesCount', { count: cond.errorCount })}
                        </span>
                      </span>
                    ) : cond.liveUnsupportedCount > 0 ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        <AlertTriangle size={11} className="shrink-0" aria-hidden="true" />
                        <span>
                          {t('conditionalBattle.status.liveUnsupported', {
                            count: cond.liveUnsupportedCount,
                          })}
                        </span>
                      </span>
                    ) : cond.blocked ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        <AlertTriangle size={11} className="shrink-0" aria-hidden="true" />
                        <span>{t('conditionalBattle.status.blocked')}</span>
                      </span>
                    ) : cond.hostRuntimeReady ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 size={11} className="shrink-0" aria-hidden="true" />
                        <span>{t('conditionalBattle.status.ready')}</span>
                      </span>
                    ) : cond.warningCount > 0 ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        <AlertTriangle size={11} className="shrink-0" aria-hidden="true" />
                        <span>
                          {t('conditionalBattle.status.issuesCount', {
                            count: cond.warningCount,
                          })}
                        </span>
                      </span>
                    ) : null}
                  </>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-error/35 bg-error/10 px-2 py-0.5 text-[11px] font-medium text-error">
                    <AlertCircle size={11} className="shrink-0" aria-hidden="true" />
                    <span>
                      {t(
                        cond.state === 'invalid'
                          ? 'conditionalBattle.status.invalid'
                          : 'conditionalBattle.status.unsupported',
                      )}
                    </span>
                  </span>
                )}
              </span>
            )}
          </button>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-bg-tertiary/30 px-4 py-2">
            <span className="min-w-0 truncate text-[11px] text-text-muted">
              {t('battleIdentity.rawCommandHint')}
            </span>
            <button
              type="button"
              data-testid="battle-identity-raw-cmd-btn"
              className="inline-flex min-h-[40px] sm:min-h-[30px] shrink-0 items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-secondary transition-colors hover:border-accent/45 hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              aria-label={t('preferences.editCommand')}
              title={t('preferences.editCommand')}
              onClick={openCmdEditor}
            >
              <Terminal size={14} aria-hidden="true" />
              <span>{t('battleIdentity.rawCommandButton')}</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Inline Name & Notes rows embedded inside Step 1 Basics Card */
export function BattleNameNotesRows({
  data,
  onChanged,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
}) {
  const { t } = useTranslation('fgaa');
  const [editing, setEditing] = useState<'autoskill_name' | 'autoskill_notes' | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState(false);

  const open = (field: 'autoskill_name' | 'autoskill_notes') => {
    setDraft(String(data[field] ?? ''));
    setError(false);
    setEditing(field);
  };

  const apply = () => {
    if (!editing) return;
    if (editing === 'autoskill_name' && !draft.trim()) {
      setError(true);
      return;
    }
    onChanged({ [editing]: draft });
    setEditing(null);
  };

  return (
    <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-bg-primary/70">
      {(['autoskill_name', 'autoskill_notes'] as const).map((field) => (
        <div key={field}>
          {editing === field ? (
            <InlineFieldEditor
              field={field}
              label={t(field === 'autoskill_name' ? 'name' : 'notes')}
              draft={draft}
              error={error}
              multiline={field === 'autoskill_notes'}
              onChangeDraft={setDraft}
              onCancel={() => setEditing(null)}
              onApply={apply}
            />
          ) : (
            <button
              type="button"
              className="flex min-h-[44px] w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
              onClick={() => open(field)}
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[11px] font-medium text-text-secondary">
                  {t(field === 'autoskill_name' ? 'name' : 'notes')}
                </span>
                <span
                  className={`block truncate text-sm ${
                    field === 'autoskill_name'
                      ? 'font-semibold text-text-primary'
                      : 'text-text-secondary'
                  }`}
                >
                  {String(data[field] ?? '').trim() || '—'}
                </span>
              </span>
              <ChevronRight size={15} className="shrink-0 text-text-muted" aria-hidden="true" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/** Backwards-compatible combined component (used by standalone unit tests) */
export function BattleIdentity({
  data,
  onChanged,
  onOpenSkills,
}: {
  data: FgaConfig;
  onChanged(changes: FgaConfig): void;
  onOpenSkills(): void;
}) {
  const { t } = useTranslation('fgaa');
  return (
    <>
      <BattleSkillCard data={data} onChanged={onChanged} onOpenSkills={onOpenSkills} />
      <section className="fga-config-card p-3" aria-label={t('name')}>
        <BattleNameNotesRows data={data} onChanged={onChanged} />
      </section>
    </>
  );
}
