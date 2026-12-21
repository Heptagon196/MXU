import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Swords, Terminal } from 'lucide-react';
import { formInputClass } from '@/components/FormControls';
import type { FgaConfig } from './battleLibrary';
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

function Summary({ command }: { command: string }) {
  const { t } = useTranslation('fgaa');
  if (!command) return <span className="fga-config-value">{t('noCommand')}</span>;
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
              <Summary command={String(data.autoskill_cmd ?? '')} />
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
