import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChaldeaRegion } from './chaldeaConfig';
import type { FormationSlot } from './formation';
import { CatalogPicker } from './CatalogPicker';
import { queryChaldeaCatalog, type CatalogEntry } from './chaldeaCatalog';
import { FormationSliderControl } from './FormationTouchControls';

type Skills = NonNullable<FormationSlot['customPassives']>;
export function FormationCustomPassives({
  selected,
  region,
  onChange,
  onVersion,
}: {
  selected: Skills;
  region: ChaldeaRegion;
  onChange(value: Skills): void;
  onVersion(version: number): void;
}) {
  const { t } = useTranslation('fgaa');
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<Record<number, CatalogEntry>>({});
  const signature = JSON.stringify(selected.map((s) => s.id));
  useEffect(() => {
    const controller = new AbortController();
    setEntries({});
    const ids = JSON.parse(signature) as number[];
    for (let offset = 0; offset < ids.length; offset += 100) {
      void queryChaldeaCatalog(
        { kind: 'skill', region, ids: ids.slice(offset, offset + 100), limit: 100 },
        controller.signal,
      )
        .then((result) => {
          if (!controller.signal.aborted)
            setEntries((previous) => ({
              ...previous,
              ...Object.fromEntries(result.entries.map((e) => [e.id, e])),
            }));
        })
        .catch(() => {
          /* Preserve IDs and levels while data is unavailable. */
        });
    }
    return () => controller.abort();
  }, [signature, region]);
  return (
    <details className="formation-boards formation-custom-passives">
      <summary>
        {t('formation.customPassives')} · {selected.length}
      </summary>
      <p>{t('formation.customPassiveHint')}</p>
      <div className="formation-tools">
        <button type="button" onClick={() => setOpen(true)}>
          {t('formation.customPassiveSelect')}
        </button>
        <button type="button" disabled={!selected.length} onClick={() => onChange([])}>
          {t('formation.boardClear')}
        </button>
      </div>
      <div className="formation-board-grid">
        {selected.map((skill) => {
          const skillName = entries[skill.id]?.name ?? t('formation.unresolvedSkill');
          return (
            <div key={skill.id} className="formation-custom-passive-item">
              <span className="formation-custom-passive-name">{skillName}</span>
              <FormationSliderControl
                label={t('formation.customPassiveLevelByName', { name: skillName })}
                value={skill.level}
                min={1}
                max={entries[skill.id]?.maxLevel ?? 10}
                step={1}
                compact
                onChange={(level) =>
                  onChange(selected.map((s) => (s.id === skill.id ? { ...s, level } : s)))
                }
              />
              <button
                type="button"
                onClick={() => onChange(selected.filter((s) => s.id !== skill.id))}
              >
                {t('formation.customPassiveRemoveByName', { name: skillName })}
              </button>
            </div>
          );
        })}
      </div>
      {open && (
        <CatalogPicker
          kind="skill"
          region={region}
          selected={selected.map((s) => s.id)}
          multiple
          onClose={() => setOpen(false)}
          onApply={(ids, version) => {
            onChange(ids.map((id) => selected.find((s) => s.id === id) ?? { id, level: null }));
            onVersion(version);
            setOpen(false);
          }}
        />
      )}
    </details>
  );
}
