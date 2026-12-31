import { useTranslation } from 'react-i18next';
import type { CatalogEntry } from './chaldeaCatalog';

export function FormationExtraPassives({
  selected,
  entry,
  onChange,
}: {
  selected: number[];
  entry?: CatalogEntry;
  onChange(ids: number[]): void;
}) {
  const { t } = useTranslation('fgaa');
  const choices = entry?.extraPassives ?? [];
  const missing = selected.filter((id) => !choices.some((s) => s.id === id));
  return (
    <details className="formation-boards formation-extra-passives">
      <summary>
        {t('formation.extraPassives')} · {selected.length}
      </summary>
      <p>{t('formation.extraPassiveHint')}</p>
      <div className="formation-tools">
        <button
          type="button"
          disabled={!choices.some((s) => !s.hidden)}
          onClick={() =>
            onChange([...new Set([...selected, ...choices.filter((s) => !s.hidden).map((s) => s.id)])])
          }
        >
          {t('formation.boardAll')}
        </button>
        <button type="button" disabled={!selected.length} onClick={() => onChange([])}>
          {t('formation.boardClear')}
        </button>
      </div>
      {!choices.length && <p>{t('formation.extraPassiveUnavailable')}</p>}
      <div className="formation-board-grid">
        {[
          ...choices,
          ...missing.map((id) => ({
            id,
            name: t('formation.unresolvedSkill'),
            events: [] as string[],
            minBond: 0,
            hidden: false,
          })),
        ].map((skill) => (
          <label key={skill.id}>
            <input
              type="checkbox"
              disabled={skill.hidden && !selected.includes(skill.id)}
              value={skill.id}
              checked={selected.includes(skill.id)}
              onChange={(e) =>
                onChange(
                  e.target.checked
                    ? [...selected, skill.id]
                    : selected.filter((id) => id !== skill.id),
                )
              }
            />
            <span>
              {skill.name}
              {skill.hidden && <small>{t('formation.extraPassiveHidden')}</small>}
              {skill.minBond > 0 && (
                <small>{t('formation.extraPassiveBond', { level: skill.minBond })}</small>
              )}
              {skill.events.length > 0 && <small>{skill.events.join(' / ')}</small>}
            </span>
          </label>
        ))}
      </div>
    </details>
  );
}
