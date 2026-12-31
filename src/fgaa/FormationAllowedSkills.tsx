import { useTranslation } from 'react-i18next';
import type { CatalogEntry } from './chaldeaCatalog';

export function FormationAllowedSkills({
  selected,
  entry,
  onChange,
}: {
  selected: number[];
  entry?: CatalogEntry;
  onChange(ids: number[]): void;
}) {
  const { t } = useTranslation('fgaa');
  const choices = entry?.allowedExtraSkills ?? [];
  const missing = selected.filter((id) => !choices.some((s) => s.id === id));
  return (
    <details className="formation-boards formation-allowed-skills">
      <summary>
        {t('formation.allowedSkills')} · {selected.length}
      </summary>
      <p>{t('formation.allowedSkillHint')}</p>
      <div className="formation-tools">
        <button type="button" disabled={!selected.length} onClick={() => onChange([])}>
          {t('formation.boardClear')}
        </button>
      </div>
      <div className="formation-board-grid">
        {choices.map((skill) => (
          <label key={`${skill.eventId}:${skill.id}`}>
            <input
              type="checkbox"
              value={skill.id}
              checked={selected.includes(skill.id)}
              onChange={(e) => {
                const group = choices
                  .filter((s) => s.eventId === skill.eventId && s.groupId === skill.groupId)
                  .map((s) => s.id);
                onChange(
                  e.target.checked
                    ? [...selected.filter((id) => !group.includes(id)), skill.id]
                    : selected.filter((id) => id !== skill.id),
                );
              }}
            />
            <span>
              {skill.name}
              {skill.eventName && <small>{skill.eventName}</small>}
            </span>
          </label>
        ))}
        {missing.map((id) => (
          <label key={id}>
            <input
              type="checkbox"
              checked
              value={id}
              onChange={() => onChange(selected.filter((s) => s !== id))}
            />
            <span>{t('formation.unresolvedSkill')}</span>
          </label>
        ))}
      </div>
    </details>
  );
}
