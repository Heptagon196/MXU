import { useMemo, useState } from 'react';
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
import { parseCommand, actionCommand, type Action } from './skillPlan';
import './battlePreferences.css';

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
    return (
      <span className="fga-config-tokens">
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
    );
  } catch {
    return <span className="fga-config-raw">{command}</span>;
  }
}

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
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState(false);
  const cond = useMemo(() => summarizeConditionalBattle(data), [data]);
  const hasActiveCond = cond.state === 'ready' && cond.turnCount > 0;
  const isCondBroken = cond.state === 'invalid' || cond.state === 'unsupported';
  const showCondStatusStrip = cond.state !== 'absent' && (hasActiveCond || isCondBroken);
  const open = (field: string) => {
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
    if (editing === 'autoskill_cmd' && draft !== String(data.autoskill_cmd ?? '')) {
      try {
        parseCommand(draft);
      } catch {
        setError(true);
        return;
      }
    }
    onChanged({ [editing]: draft });
    setEditing(null);
  };
  const editor = (field: string, label: string, multiline = false) => (
    <form
      className="fga-config-text-editor"
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setEditing(null);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        setEditing(null);
      }}
    >
      <label>
        {label}
        {multiline ? (
          <textarea
            className={formInputClass}
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={4}
          />
        ) : (
          <input
            className={formInputClass}
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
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
        <button type="button" onClick={() => setEditing(null)}>
          {t('skill.cancel')}
        </button>
        <button type="submit">{t('preferences.confirm')}</button>
      </div>
    </form>
  );
  return (
    <>
      <section className="fga-config-card fga-skill-hero" aria-label={t('skill.title')}>
        {editing === 'autoskill_cmd' ? (
          editor('autoskill_cmd', t('skill.title'), true)
        ) : (
          <div className="fga-config-skill-row">
            <button
              type="button"
              className="fga-config-preference"
              aria-label={t('skill.open')}
              onClick={onOpenSkills}
            >
              <span className="fga-skill-hero-head">
                <span className="fga-skill-hero-badge" aria-hidden="true">
                  <Swords size={15} />
                </span>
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
            <button
              type="button"
              className="fga-config-terminal"
              aria-label={t('preferences.editCommand')}
              title={t('preferences.editCommand')}
              onClick={() => open('autoskill_cmd')}
            >
              <Terminal size={18} />
            </button>
          </div>
        )}
      </section>
      <section className="fga-config-card" aria-label={t('name')}>
        {(['autoskill_name', 'autoskill_notes'] as const).map((field) => (
          <div key={field}>
            {editing === field ? (
              editor(
                field,
                t(field === 'autoskill_name' ? 'name' : 'notes'),
                field === 'autoskill_notes',
              )
            ) : (
              <button type="button" className="fga-config-preference fga-config-preference-row" onClick={() => open(field)}>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block fga-config-label">
                    {t(field === 'autoskill_name' ? 'name' : 'notes')}
                  </span>
                  <span className="block fga-config-value">
                    {String(data[field] ?? '').trim() || '—'}
                  </span>
                </span>
                <ChevronRight size={16} className="shrink-0 text-text-muted" aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
      </section>
    </>
  );
}
